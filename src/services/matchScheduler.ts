import { Op, QueryTypes } from 'sequelize';
import sequelize from '../config/database';
import Match from '../models/Match';
import Notification from '../models/Notification';
import { notifyMatchReminder, notifyStatsReminder } from './pushNotifications';
import { debugLog } from '../utils/debugLog';

// Track which matches have already been notified to avoid duplicate notifications
const notifiedMatches = new Set<string>();
let schedulerRunInProgress = false;

const isConnectionTerminatedError = (error: unknown): boolean => {
  const err = error as {
    message?: string;
    code?: string;
    original?: { message?: string; code?: string };
    parent?: { message?: string; code?: string };
  };

  const code = String(err?.code || err?.original?.code || err?.parent?.code || '').toUpperCase();
  const message = `${err?.message || ''} ${err?.original?.message || ''} ${err?.parent?.message || ''}`.toLowerCase();

  if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', '57P01', '57P02', '57P03'].includes(code)) {
    return true;
  }

  return (
    message.includes('connection terminated unexpectedly') ||
    message.includes('terminating connection due to administrator command') ||
    message.includes('connection reset by peer') ||
    message.includes('connection refused') ||
    message.includes('connection is closed')
  );
};

const withDbReconnectRetry = async <T>(label: string, operation: () => Promise<T>): Promise<T> => {
  try {
    return await operation();
  } catch (error) {
    if (!isConnectionTerminatedError(error)) throw error;

    console.warn(`[Scheduler] DB connection dropped during "${label}". Reconnecting and retrying once...`);
    await sequelize.authenticate();
    return await operation();
  }
};

/**
 * Check for matches that have ended and update their status + send notifications
 * Runs periodically to:
 * 1. Update match status from SCHEDULED to RESULT_UPLOADED when match time ends
 * 2. Notify players when match time is over
 */
export async function checkEndedMatches() {
  if (schedulerRunInProgress) {
    debugLog('[Scheduler] Skipping checkEndedMatches: previous run still in progress');
    return;
  }

  schedulerRunInProgress = true;

  try {
    const now = new Date();
    debugLog('[Scheduler] Checking for ended matches at:', now.toISOString());

    // Find SCHEDULED matches that have ended (end time has passed)
    const scheduledEndedMatches = await withDbReconnectRetry('load scheduled-ended matches', () =>
      Match.findAll({
        where: {
          end: {
            [Op.lte]: now,
          },
          status: 'SCHEDULED',
          archived: false,
        },
        attributes: ['id', 'homeTeamName', 'awayTeamName', 'end', 'location', 'leagueId', 'archived', 'status'],
      })
    );

    if (scheduledEndedMatches.length > 0) {
      console.log(`[Scheduler] Found ${scheduledEndedMatches.length} ended scheduled match(es). Updating to RESULT_UPLOADED...`);

      for (const match of scheduledEndedMatches) {
        try {
          await withDbReconnectRetry(`update match status for ${match.id}`, () =>
            Match.update(
              { status: 'RESULT_UPLOADED' },
              { where: { id: match.id } }
            )
          );
          console.log(`[Scheduler] Updated match ${match.id} => RESULT_UPLOADED`);
        } catch (updateError) {
          console.error(`[Scheduler] Failed to update match ${match.id}:`, updateError);
        }
      }
    }

    // Find ended matches for notification (both newly updated and already
    // RESULT_UPLOADED/RESULT_PUBLISHED). Windowed to the last 48h: older
    // matches were notified long ago, and scanning full history every
    // minute was the scheduler's main cost as data grew.
    const endedWindowStart = new Date(now.getTime() - 48 * 60 * 60 * 1000);
    const endedMatches = await withDbReconnectRetry('load ended matches for notifications', () =>
      Match.findAll({
        where: {
          end: {
            [Op.lte]: now,
            [Op.gte]: endedWindowStart,
          },
          status: {
            [Op.in]: ['RESULT_UPLOADED', 'RESULT_PUBLISHED'],
          },
          archived: false,
        },
        attributes: ['id', 'homeTeamName', 'awayTeamName', 'end', 'location', 'leagueId', 'archived', 'status'],
      })
    );

    if (endedMatches.length === 0) {
      debugLog('[Scheduler] No ended matches found for notification');
      return;
    }

    debugLog(`[Scheduler] Processing ${endedMatches.length} ended match(es) for notifications`);

    // Bulk-check which of these matches already have MATCH_ENDED
    // notifications (one query instead of one JSONB lookup per match).
    const pendingMatches = endedMatches.filter((m) => !m.archived && !notifiedMatches.has(m.id));
    if (pendingMatches.length > 0) {
      try {
        const existingRows = await withDbReconnectRetry('bulk check MATCH_ENDED notifications', async () =>
          (await sequelize.query(
            `SELECT DISTINCT meta->>'matchId' AS "matchId" FROM notifications
              WHERE type = 'MATCH_ENDED' AND meta->>'matchId' IN (:matchIds)`,
            {
              replacements: { matchIds: pendingMatches.map((m) => m.id) },
              type: QueryTypes.SELECT,
            }
          )) as Array<{ matchId: string }>
        );
        existingRows.forEach((r) => {
          if (r.matchId) notifiedMatches.add(String(r.matchId));
        });
      } catch (bulkErr) {
        console.error('[Scheduler] Bulk MATCH_ENDED check failed; per-match checks will run:', bulkErr);
      }
    }

    for (const match of endedMatches) {
      if (match.archived) {
        continue;
      }

      if (notifiedMatches.has(match.id)) {
        continue;
      }

      // Get all players from both teams (home and away)
      const homeTeamPlayers = await withDbReconnectRetry(
        `load home players for ${match.id}`,
        async () =>
          (await sequelize.query(
            `SELECT DISTINCT "userId" FROM "UserHomeMatches" WHERE "matchId" = :matchId`,
            {
              replacements: { matchId: match.id },
              type: QueryTypes.SELECT,
            }
          )) as Array<{ userId: string }>
      );

      const awayTeamPlayers = await withDbReconnectRetry(
        `load away players for ${match.id}`,
        async () =>
          (await sequelize.query(
            `SELECT DISTINCT "userId" FROM "UserAwayMatches" WHERE "matchId" = :matchId`,
            {
              replacements: { matchId: match.id },
              type: QueryTypes.SELECT,
            }
          )) as Array<{ userId: string }>
      );

      const allPlayerIds = [
        ...homeTeamPlayers.map((p) => p.userId),
        ...awayTeamPlayers.map((p) => p.userId),
      ].filter(Boolean);

      if (allPlayerIds.length === 0) {
        notifiedMatches.add(match.id);
        continue;
      }

      for (const userId of allPlayerIds) {
        try {
          await withDbReconnectRetry(`create MATCH_ENDED notification for user ${userId}`, () =>
            (Notification as any).create({
              user_id: userId,
              type: 'MATCH_ENDED',
              title: 'Match Has Ended!',
              body: `The match "${match.homeTeamName} vs ${match.awayTeamName}" at ${match.location} has ended. Thank you for participating!`,
              meta: {
                matchId: match.id,
                leagueId: match.leagueId,
                matchEndTime: match.end ? new Date(match.end as unknown as string | Date).toISOString() : null,
              },
              read: false,
              created_at: new Date(),
            })
          );
        } catch (notifError) {
          console.error(`[Scheduler] Failed to send notification to user ${userId}:`, notifError);
        }
      }

      notifiedMatches.add(match.id);
    }
  } catch (error) {
    console.error('Error in checkEndedMatches scheduler:', error);
  } finally {
    schedulerRunInProgress = false;
  }
}

/**
 * Push reminders 24h and 1h before kickoff.
 * Windows are ±10 minutes around the target so the 60s loop always
 * catches a match even after a restart; the push log dedupe key
 * (which includes kickoff time) prevents repeats and re-arms the
 * reminder if the match is rescheduled. Cancelled matches are
 * archived/deleted in this system, so those are excluded.
 */
export async function checkMatchReminders() {
  const now = Date.now();
  const HOUR = 60 * 60 * 1000;
  const WINDOW = 10 * 60 * 1000;

  const windows: Array<{ kind: '24h' | '1h'; from: Date; to: Date }> = [
    { kind: '24h', from: new Date(now + 24 * HOUR - WINDOW), to: new Date(now + 24 * HOUR + WINDOW) },
    { kind: '1h', from: new Date(now + HOUR - WINDOW), to: new Date(now + HOUR + WINDOW) },
  ];

  for (const { kind, from, to } of windows) {
    try {
      const matches = await withDbReconnectRetry(`load ${kind} match reminders`, () =>
        Match.findAll({
          where: {
            status: 'SCHEDULED',
            archived: false,
            deleted: false,
            start: { [Op.between]: [from, to] },
          },
          attributes: ['id', 'leagueId', 'homeTeamName', 'awayTeamName', 'location', 'start', 'end', 'status', 'archived', 'deleted'],
        })
      );

      for (const match of matches) {
        await notifyMatchReminder(match as any, kind);
      }
    } catch (error) {
      console.error(`[Scheduler] Error in ${kind} match reminders:`, error);
    }
  }
}

/**
 * Second stats/votes reminder: 24h after the match ended, to players
 * who still have not submitted. Limited to results published in the
 * last 7 days so deploying this does not blast reminders for ancient
 * matches. Dedupe in the push log makes each reminder one-time.
 */
export async function checkStatsReminders() {
  try {
    const now = Date.now();
    const DAY = 24 * 60 * 60 * 1000;

    const matches = await withDbReconnectRetry('load stats reminder matches', () =>
      Match.findAll({
        where: {
          status: 'RESULT_PUBLISHED',
          archived: false,
          deleted: false,
          end: { [Op.lte]: new Date(now - DAY) },
          resultPublishedAt: { [Op.gte]: new Date(now - 7 * DAY) },
        },
        attributes: ['id', 'leagueId', 'homeTeamName', 'awayTeamName', 'location', 'start', 'end', 'status', 'archived', 'deleted'],
      })
    );

    for (const match of matches) {
      await notifyStatsReminder(match as any, 2);
    }
  } catch (error) {
    console.error('[Scheduler] Error in stats reminders:', error);
  }
}

/**
 * Start the match end notification scheduler
 * Checks every minute for matches that have ended
 */
export function startMatchEndScheduler() {
  console.log('Starting Match End Notification Scheduler...');

  const runTick = async () => {
    // Each job is isolated: one failing must not stop the others.
    try {
      await checkEndedMatches();
    } catch (error) {
      console.error('[Scheduler] checkEndedMatches tick failed:', error);
    }
    try {
      await checkMatchReminders();
    } catch (error) {
      console.error('[Scheduler] checkMatchReminders tick failed:', error);
    }
    try {
      await checkStatsReminders();
    } catch (error) {
      console.error('[Scheduler] checkStatsReminders tick failed:', error);
    }
  };

  // Run immediately on startup
  void runTick();

  // Then run every 1 minute (60000ms)
  const intervalId = setInterval(() => {
    void runTick();
  }, 60000);

  return intervalId;
}

/**
 * Clear the notified matches cache (useful for testing or manual reset)
 */
export function clearNotifiedMatchesCache() {
  notifiedMatches.clear();
  console.log('Notified matches cache cleared');
}

