/**
 * Firebase Cloud Messaging push notifications (mobile app only).
 *
 * Automated categories (see CONTRACT.md), each gated by a user toggle:
 *  - match_reminders: 24h + 1h before kickoff
 *  - stats_reminders: score uploaded + 24h after match end
 *  - achievements:    achievement unlocks + XP tier milestones
 *
 * Plus category 'general': every other in-app (Alerts) notification
 * also sends a push, via initInAppNotificationPushHook(). General
 * pushes always send — the three toggles only gate the automated
 * categories above.
 *
 * Behaviour guarantees:
 *  - Preferences are checked at send time, so toggles apply immediately.
 *  - Dedupe via push_notification_log unique (user_id, dedupe_key):
 *    the log row is inserted before sending, so a reminder can never
 *    be sent twice to the same user, even across restarts.
 *  - Every automated push also creates an in-app Notification row for
 *    the Alerts list, marked meta.pushSent so the hook does not
 *    double-push it.
 *  - Degrades gracefully when Firebase env vars are not set yet:
 *    FCM sends become no-ops (one warning logged), in-app rows,
 *    preferences and device registration all keep working.
 *  - Nothing in here throws to callers; failures are logged.
 *
 * Firebase credentials come from env only (never code):
 *  FIREBASE_SERVICE_ACCOUNT_JSON  full service-account JSON string, OR
 *  FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY
 */
import { QueryTypes, UniqueConstraintError } from 'sequelize';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import sequelize from '../config/database';
import models from '../models';

const { User, Notification, DeviceToken, NotificationPreference, PushNotificationLog, MatchAvailability } = models;

export type PushCategory = 'match_reminders' | 'stats_reminders' | 'achievements' | 'general';

export interface NotificationPreferences {
  matchReminders: boolean;
  statsReminders: boolean;
  achievements: boolean;
}

export const DEFAULT_PREFERENCES: NotificationPreferences = {
  matchReminders: true,
  statsReminders: true,
  achievements: true,
};

/** Minimal match shape the reminder helpers need (Sequelize row or plain object). */
export interface PushMatch {
  id: string;
  leagueId?: string | null;
  homeTeamName?: string | null;
  awayTeamName?: string | null;
  location?: string | null;
  start?: Date | string | null;
  end?: Date | string | null;
  status?: string | null;
  archived?: boolean | null;
  deleted?: boolean | null;
}

// ---------------------------------------------------------------------------
// XP tiers (same thresholds as website/app)
// ---------------------------------------------------------------------------

export const XP_TIERS = [
  { name: 'Rookie', minXp: 0 },
  { name: 'Rising Star', minXp: 500 },
  { name: 'Baller', minXp: 2500 },
  { name: 'Pro', minXp: 5000 },
  { name: 'Elite', minXp: 15000 },
  { name: 'Champion Footballer', minXp: 25000 },
  { name: 'GOAT', minXp: 50000 },
] as const;

export function tierIndexForXp(xp: number): number {
  const value = Number.isFinite(xp) ? xp : 0;
  let index = 0;
  XP_TIERS.forEach((tier, i) => {
    if (value >= tier.minXp) index = i;
  });
  return index;
}

export function tierForXp(xp: number): { name: string; minXp: number; index: number } {
  const index = tierIndexForXp(xp);
  return { ...XP_TIERS[index], index };
}

// ---------------------------------------------------------------------------
// Copy + dedupe keys (exact wording from CONTRACT.md)
// ---------------------------------------------------------------------------

export function formatKickoffTime(start: Date | string): string {
  return new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Europe/London',
  }).format(new Date(start));
}

const teamNames = (match: PushMatch) => ({
  home: match.homeTeamName || 'Home',
  away: match.awayTeamName || 'Away',
  location: match.location || 'TBC',
});

export function matchReminderCopy(match: PushMatch, kind: '24h' | '1h'): { title: string; body: string } {
  const { home, away, location } = teamNames(match);
  const time = match.start ? formatKickoffTime(match.start) : '';
  if (kind === '24h') {
    return {
      title: 'Match tomorrow ⚽',
      body: `${home} vs ${away} kicks off tomorrow at ${time} (${location}).`,
    };
  }
  return {
    title: 'Match in 1 hour ⚽',
    body: `${home} vs ${away} kicks off at ${time} (${location}). See you there!`,
  };
}

export function statsReminderCopy(match: PushMatch, stage: 1 | 2): { title: string; body: string } {
  if (stage === 1) {
    return {
      title: 'Your match stats are waiting! ⚽',
      body: "The final score has been added. Don't forget to enter your statistics and cast your votes!",
    };
  }
  const { home, away } = teamNames(match);
  return {
    title: 'Reminder: match stats still waiting ⚽',
    body: `You still haven't entered your statistics and votes for ${home} vs ${away}. Tap to complete them now!`,
  };
}

export function achievementCopy(achievementName: string): { title: string; body: string } {
  return {
    title: 'Achievement unlocked! 🏆',
    body: `Check out your latest reward — ${achievementName}!`,
  };
}

export function tierCopy(tierName: string): { title: string; body: string } {
  return {
    title: "You've moved up the rankings! 🎉",
    body:
      tierName === 'GOAT'
        ? 'Congratulations on reaching GOAT status!'
        : `Congratulations on reaching ${tierName} Level!`,
  };
}

/** Includes kickoff time so a rescheduled match re-arms its reminders. */
export function matchReminderDedupeKey(match: PushMatch, kind: '24h' | '1h'): string {
  const startIso = match.start ? new Date(match.start).toISOString() : 'unknown';
  return `match_reminder:${kind}:${match.id}:${startIso}`;
}

export function statsReminderDedupeKey(matchId: string, stage: 1 | 2): string {
  return `stats_reminder:${stage}:${matchId}`;
}

export function achievementDedupeKey(achievementId: string, countAfter: number): string {
  return `achievement:${achievementId}:${countAfter}`;
}

export function tierDedupeKey(tierName: string): string {
  return `tier:${tierName}`;
}

export function preferenceAllows(prefs: NotificationPreferences, category: PushCategory): boolean {
  // 'general' (mirrored Alerts notifications) always pushes; the three
  // toggles only gate the automated categories.
  if (category === 'general') return true;
  if (category === 'match_reminders') return prefs.matchReminders;
  if (category === 'stats_reminders') return prefs.statsReminders;
  return prefs.achievements;
}

// ---------------------------------------------------------------------------
// Firebase init (lazy, env-only, graceful when unconfigured)
// ---------------------------------------------------------------------------

let firebaseState: 'uninitialized' | 'ready' | 'unconfigured' | 'failed' = 'uninitialized';

function readServiceAccount(): { projectId: string; clientEmail: string; privateKey: string } | null {
  const json = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (json && json.trim()) {
    try {
      const parsed = JSON.parse(json);
      const projectId = parsed.project_id || parsed.projectId;
      const clientEmail = parsed.client_email || parsed.clientEmail;
      const privateKey = parsed.private_key || parsed.privateKey;
      if (projectId && clientEmail && privateKey) {
        return { projectId, clientEmail, privateKey: String(privateKey).replace(/\\n/g, '\n') };
      }
      console.warn('[Push] FIREBASE_SERVICE_ACCOUNT_JSON is missing project_id/client_email/private_key');
      return null;
    } catch (err) {
      console.warn('[Push] FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON:', (err as Error).message);
      return null;
    }
  }

  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY;
  if (projectId && clientEmail && privateKey) {
    return { projectId, clientEmail, privateKey: privateKey.replace(/\\n/g, '\n') };
  }
  return null;
}

/** Returns the FCM messaging client, or null when Firebase is not configured. */
function getMessagingClient(): any | null {
  if (firebaseState === 'unconfigured' || firebaseState === 'failed') return null;
  try {
    if (getApps().length === 0) {
      const serviceAccount = readServiceAccount();
      if (!serviceAccount) {
        firebaseState = 'unconfigured';
        console.warn(
          '[Push] Firebase not configured (set FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_PROJECT_ID/FIREBASE_CLIENT_EMAIL/FIREBASE_PRIVATE_KEY). ' +
            'Push sends are no-ops; in-app notifications still created.'
        );
        return null;
      }
      initializeApp({ credential: cert(serviceAccount) });
      console.log(`[Push] Firebase initialized for project ${serviceAccount.projectId}`);
    }
    firebaseState = 'ready';
    return getMessaging();
  } catch (err) {
    firebaseState = 'failed';
    console.error('[Push] Firebase init failed; push sends disabled:', err);
    return null;
  }
}

export function isFirebaseConfigured(): boolean {
  return readServiceAccount() !== null;
}

// ---------------------------------------------------------------------------
// Preferences + devices
// ---------------------------------------------------------------------------

export async function getPreferences(userId: string): Promise<NotificationPreferences> {
  const row = await NotificationPreference.findOne({ where: { user_id: userId } });
  if (!row) return { ...DEFAULT_PREFERENCES };
  return {
    matchReminders: row.match_reminders !== false,
    statsReminders: row.stats_reminders !== false,
    achievements: row.achievements !== false,
  };
}

export async function updatePreferences(
  userId: string,
  partial: Partial<NotificationPreferences>
): Promise<NotificationPreferences> {
  const [row] = await NotificationPreference.findOrCreate({
    where: { user_id: userId },
    defaults: { user_id: userId },
  });
  const updates: Record<string, boolean> = {};
  if (typeof partial.matchReminders === 'boolean') updates.match_reminders = partial.matchReminders;
  if (typeof partial.statsReminders === 'boolean') updates.stats_reminders = partial.statsReminders;
  if (typeof partial.achievements === 'boolean') updates.achievements = partial.achievements;
  if (Object.keys(updates).length > 0) {
    await row.update(updates);
  }
  return getPreferences(userId);
}

/** Upsert by token — a token may move to a different user on a shared device. */
export async function registerDevice(userId: string, token: string, platform: string): Promise<void> {
  const now = new Date();
  const existing = await DeviceToken.findOne({ where: { token } });
  if (existing) {
    await existing.update({ user_id: userId, platform, last_seen_at: now });
    return;
  }
  try {
    await DeviceToken.create({ user_id: userId, token, platform, last_seen_at: now });
  } catch (err) {
    if (err instanceof UniqueConstraintError) {
      // Lost a race with a concurrent registration of the same token.
      await DeviceToken.update(
        { user_id: userId, platform, last_seen_at: now },
        { where: { token } }
      );
      return;
    }
    throw err;
  }
}

export async function removeDevice(token: string): Promise<void> {
  await DeviceToken.destroy({ where: { token } });
}

// ---------------------------------------------------------------------------
// Core send
// ---------------------------------------------------------------------------

export interface PushPayload {
  category: PushCategory;
  /**
   * Automated types: 'match_reminder_24h' | 'match_reminder_1h' |
   * 'stats_reminder' | 'achievement_unlocked' | 'tier_up'. For
   * 'general' pushes this is the in-app notification's own type
   * (MATCH_CREATED, MATCH_ENDED, ...).
   */
  type: string;
  title: string;
  body: string;
  dedupeKey: string;
  matchId?: string | null;
  data?: {
    screen?: string;
    matchId?: string;
    leagueId?: string;
    url?: string;
    [key: string]: string | undefined;
  };
}

const IN_APP_TYPE: Record<string, string> = {
  match_reminder_24h: 'MATCH_REMINDER',
  match_reminder_1h: 'MATCH_REMINDER',
  stats_reminder: 'STATS_REMINDER',
  achievement_unlocked: 'ACHIEVEMENT_UNLOCKED',
  tier_up: 'TIER_UP',
};

const isUniqueViolation = (err: any): boolean =>
  err instanceof UniqueConstraintError ||
  err?.name === 'SequelizeUniqueConstraintError' ||
  err?.original?.code === '23505' ||
  err?.parent?.code === '23505';

/**
 * Shared delivery path: dedupe log, optional in-app Alerts row, FCM
 * multicast to the user's app devices, dead-token pruning.
 * Returns true when issued, false when already sent. Never throws.
 */
async function deliverPush(
  userId: string,
  payload: PushPayload,
  options: { createInAppRow: boolean }
): Promise<boolean> {
  try {
    await ensureDeliveredColumn().catch(() => undefined);
    // Dedupe first: if this row already exists, we have sent before.
    try {
      await PushNotificationLog.create({
        user_id: userId,
        category: payload.category,
        type: payload.type,
        dedupe_key: payload.dedupeKey,
        match_id: payload.matchId || null,
        title: payload.title,
        body: payload.body,
      });
    } catch (err) {
      if (isUniqueViolation(err)) return false;
      throw err;
    }

    const data: Record<string, string> = {
      category: payload.category,
      type: payload.type,
      screen: payload.data?.screen || '',
      matchId: payload.data?.matchId || payload.matchId || '',
      leagueId: payload.data?.leagueId || '',
      url: payload.data?.url || '',
    };
    // Preserve any extra string fields the caller supplied.
    Object.entries(payload.data || {}).forEach(([key, value]) => {
      if (typeof value === 'string' && !(key in data)) data[key] = value;
    });

    if (options.createInAppRow) {
      // In-app Alerts row (always, even without devices/Firebase).
      // meta.pushSent tells the in-app hook this row already pushed.
      try {
        await Notification.create({
          user_id: userId,
          type: IN_APP_TYPE[payload.type] || payload.type,
          title: payload.title,
          body: payload.body,
          meta: {
            matchId: data.matchId || null,
            leagueId: data.leagueId || null,
            category: payload.category,
            type: payload.type,
            screen: data.screen,
            url: data.url,
            pushSent: true,
          },
          read: false,
          created_at: new Date(),
        } as any);
      } catch (err) {
        console.error(`[Push] Failed to create in-app notification for user ${userId}:`, err);
      }
    }

    const devices = await DeviceToken.findAll({
      where: { user_id: userId },
      attributes: ['token'],
    });
    if (devices.length === 0) {
      // Do NOT consume the dedupe key: the user may register a device
      // later, and the mirror sweep must be able to retry this push.
      if (!options.createInAppRow) {
        await PushNotificationLog.destroy({
          where: { user_id: userId, dedupe_key: payload.dedupeKey },
        }).catch(() => undefined);
      }
      console.log(`[Push] No registered devices for user ${userId} (${payload.type}); will retry when a device registers`);
      return false;
    }

    const messaging = getMessagingClient();
    if (!messaging) {
      if (!options.createInAppRow) {
        await PushNotificationLog.destroy({
          where: { user_id: userId, dedupe_key: payload.dedupeKey },
        }).catch(() => undefined);
      }
      console.warn(`[Push] Firebase not configured; cannot send ${payload.type} to user ${userId}; will retry once configured`);
      return false;
    }

    const tokens = devices.map((d: any) => d.token);

    const response = await messaging.sendEachForMulticast({
      tokens,
      notification: { title: payload.title, body: payload.body },
      data,
      android: {
        priority: 'high',
        notification: { channelId: payload.category },
      },
      apns: {
        payload: { aps: { sound: 'default' } },
      },
    });

    // Prune tokens FCM says are dead so we stop sending to them.
    const deadTokens: string[] = [];
    (response.responses || []).forEach((res: any, i: number) => {
      const code = res?.error?.code;
      if (
        code === 'messaging/registration-token-not-registered' ||
        code === 'messaging/invalid-registration-token'
      ) {
        deadTokens.push(tokens[i]);
      } else if (res?.error) {
        console.warn(`[Push] FCM send failed for user ${userId}:`, code || res.error.message);
      }
    });
    console.log(
      `[Push] Sent ${payload.type} to user ${userId}: ${response.successCount} ok, ${response.failureCount} failed`
    );
    if ((response.successCount || 0) > 0) {
      await PushNotificationLog.update(
        { delivered_at: new Date() } as any,
        { where: { user_id: userId, dedupe_key: payload.dedupeKey } }
      ).catch(() => undefined);
    }
    if ((response.successCount || 0) === 0) {
      if (!options.createInAppRow) {
        await PushNotificationLog.destroy({
          where: { user_id: userId, dedupe_key: payload.dedupeKey },
        }).catch(() => undefined);
      }
      console.warn(`[Push] All FCM sends failed for user ${userId} (${payload.type}); dedupe released for retry`);
    }
    if (deadTokens.length > 0) {
      await DeviceToken.destroy({ where: { token: deadTokens } });
    }

    return true;
  } catch (err) {
    console.error(`[Push] deliverPush failed for user ${userId} (${payload.type}):`, err);
    return false;
  }
}

/**
 * Send one automated-category push to one user, gated by their
 * preference toggle, and mirror it into the Alerts list.
 * Returns true when issued, false when skipped (preference off or
 * already sent). Never throws.
 */
export async function sendPushToUser(userId: string, payload: PushPayload): Promise<boolean> {
  try {
    const prefs = await getPreferences(userId);
    if (!preferenceAllows(prefs, payload.category)) return false;
  } catch (err) {
    console.error(`[Push] sendPushToUser preference check failed for user ${userId}:`, err);
    return false;
  }
  return deliverPush(userId, payload, { createInAppRow: true });
}

// ---------------------------------------------------------------------------
// Mirror every in-app (Alerts) notification to push (category 'general')
// ---------------------------------------------------------------------------

/** Minimal shape of a Notification row the hook needs. */
export interface InAppNotificationLike {
  id?: string | null;
  user_id?: string | null;
  type?: string | null;
  title?: string | null;
  body?: string | null;
  meta?: any;
}

/**
 * Derive the push data payload for a mirrored Alerts notification:
 * match context wins, then league, else home.
 */
export function inAppPushData(notification: InAppNotificationLike): {
  screen: string;
  matchId: string;
  leagueId: string;
  url: string;
} {
  const meta = (notification?.meta && typeof notification.meta === 'object' ? notification.meta : {}) as any;
  const matchId = meta.matchId ? String(meta.matchId) : '';
  const leagueId = meta.leagueId ? String(meta.leagueId) : '';
  if (matchId) {
    return { screen: 'match', matchId, leagueId, url: `/match/${matchId}` };
  }
  if (leagueId) {
    return { screen: 'league', matchId: '', leagueId, url: `/league/${leagueId}` };
  }
  return { screen: 'home', matchId: '', leagueId: '', url: '/home' };
}

/** True when this Alerts row should also go out as a push. */
export function shouldMirrorInAppNotification(notification: InAppNotificationLike): boolean {
  if (!notification?.id || !notification?.user_id) return false;
  // Rows created by sendPushToUser already pushed; don't double-send.
  if (notification.meta && typeof notification.meta === 'object' && notification.meta.pushSent === true) {
    return false;
  }
  return true;
}

/**
 * Push mirror for one Alerts notification. Always sends (no toggle
 * gates 'general'), deduped by notification id. Fire-and-forget:
 * never throws into the request that created the notification.
 */
export function pushForInAppNotification(notification: InAppNotificationLike): void {
  try {
    if (!shouldMirrorInAppNotification(notification)) return;
    const data = inAppPushData(notification);
    void deliverPush(
      String(notification.user_id),
      {
        category: 'general',
        type: String(notification.type || 'GENERAL'),
        title: String(notification.title || 'Champion Footballer'),
        body: String(notification.body || ''),
        dedupeKey: `inapp:${notification.id}`,
        matchId: data.matchId || null,
        data,
      },
      { createInAppRow: false }
    ).catch((err) => {
      console.error(`[Push] Failed to mirror in-app notification ${notification.id}:`, err);
    });
  } catch (err) {
    console.error('[Push] pushForInAppNotification failed:', err);
  }
}

let mirrorSweepRunning = false;

/**
 * Safety net for the Alerts->push mirror: every minute, find recent
 * in-app notifications that have no push log entry yet (hook missed,
 * Firebase was unconfigured, user had no device at the time, or the
 * FCM send failed) and push them now. Dedupe keys make this safe to
 * run repeatedly; notifications older than 24h are left alone so old
 * alerts never arrive as surprise pushes.
 */
let deliveredColumnEnsured = false;

export async function ensureDeliveredColumn(): Promise<void> {
  if (deliveredColumnEnsured) return;
  await sequelize.query(
    `ALTER TABLE push_notification_log ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ`
  );
  deliveredColumnEnsured = true;
}

/**
 * Retry pushes whose log row exists but which never actually reached
 * a device (created before the dedupe-release fix, while Firebase was
 * unconfigured, or before the user registered a device). Only rows
 * from the last 24h whose user now has a registered device are
 * retried, using the stored title/body; success stamps delivered_at
 * so each is retried until delivered, then never again.
 */
async function retryUndeliveredPushes(): Promise<void> {
  const messaging = getMessagingClient();
  if (!messaging) return;
  const rows = (await sequelize.query(
    `SELECT l.id, l.user_id, l.category, l.type, l.dedupe_key, l.match_id, l.title, l.body
       FROM push_notification_log l
      WHERE l.delivered_at IS NULL
        AND l.created_at >= NOW() - INTERVAL '24 hours'
        AND EXISTS (SELECT 1 FROM device_tokens d WHERE d.user_id = l.user_id)
      ORDER BY l.created_at ASC
      LIMIT 50`,
    { type: QueryTypes.SELECT }
  )) as Array<any>;
  for (const row of rows) {
    try {
      const devices = await DeviceToken.findAll({
        where: { user_id: row.user_id },
        attributes: ['token'],
      });
      if (devices.length === 0) continue;
      const response = await messaging.sendEachForMulticast({
        tokens: devices.map((d: any) => d.token),
        notification: { title: row.title, body: row.body },
        data: {
          category: String(row.category || 'general'),
          type: String(row.type || 'GENERAL'),
          screen: row.match_id ? 'match' : 'home',
          matchId: row.match_id ? String(row.match_id) : '',
          leagueId: '',
          url: row.match_id ? `/match/${row.match_id}` : '/home',
        },
        android: {
          priority: 'high',
          notification: { channelId: String(row.category || 'general') },
        },
        apns: { payload: { aps: { sound: 'default' } } },
      });
      console.log(
        `[Push] Retry ${row.type} to user ${row.user_id}: ${response.successCount} ok, ${response.failureCount} failed`
      );
      if ((response.successCount || 0) > 0) {
        await PushNotificationLog.update(
          { delivered_at: new Date() } as any,
          { where: { id: row.id } }
        ).catch(() => undefined);
      }
    } catch (err) {
      console.error(`[Push] Retry failed for log ${row.id}:`, err);
    }
  }
}

export async function sweepUnpushedInAppNotifications(): Promise<void> {
  if (mirrorSweepRunning) return;
  mirrorSweepRunning = true;
  try {
    await ensureDeliveredColumn().catch((err) =>
      console.error('[Push] delivered_at column ensure failed:', err)
    );
    await retryUndeliveredPushes().catch((err) =>
      console.error('[Push] Undelivered retry failed:', err)
    );
    const rows = (await sequelize.query(
      `SELECT n.id, n.user_id, n.type, n.title, n.body, n.meta
         FROM notifications n
         LEFT JOIN push_notification_log l
           ON l.user_id = n.user_id AND l.dedupe_key = 'inapp:' || n.id::text
        WHERE n.user_id IS NOT NULL
          AND n.created_at >= NOW() - INTERVAL '24 hours'
          AND COALESCE(n.meta->>'pushSent', '') <> 'true'
          AND l.id IS NULL
        ORDER BY n.created_at ASC
        LIMIT 50`,
      { type: QueryTypes.SELECT }
    )) as Array<InAppNotificationLike>;
    if (rows.length > 0) {
      console.log(`[Push] Mirror sweep: ${rows.length} Alerts notification(s) without push; sending now`);
      rows.forEach((row) => pushForInAppNotification(row));
    }
  } catch (err) {
    console.error('[Push] Mirror sweep failed:', err);
  } finally {
    mirrorSweepRunning = false;
  }
}

let mirrorSweepStarted = false;

/** Start the 60s mirror sweep (idempotent). */
export function startPushMirrorSweep(): void {
  if (mirrorSweepStarted) return;
  mirrorSweepStarted = true;
  void sweepUnpushedInAppNotifications();
  setInterval(() => { void sweepUnpushedInAppNotifications(); }, 60000);
  console.log('[Push] Alerts-to-push mirror sweep started (every 60s)');
}

let inAppHookRegistered = false;

/**
 * Register Sequelize hooks so EVERY Notification row creation (single
 * or bulk, anywhere in the codebase) also sends a push to that user.
 * Call once at startup; safe to call again (no double registration).
 */
export function initInAppNotificationPushHook(): void {
  if (inAppHookRegistered) return;
  inAppHookRegistered = true;

  Notification.afterCreate((instance: any) => {
    pushForInAppNotification(instance);
  });
  Notification.afterBulkCreate((instances: readonly any[]) => {
    (instances || []).forEach((instance) => pushForInAppNotification(instance));
  });

  console.log('[Push] In-app notification push mirror hook registered');
}

// ---------------------------------------------------------------------------
// Recipient resolution
// ---------------------------------------------------------------------------

/** Registered (non-guest) home+away team players for a match. */
export async function getMatchPlayerIds(matchId: string): Promise<string[]> {
  const rows = (await sequelize.query(
    `SELECT DISTINCT p."userId" AS "userId"
       FROM (
         SELECT "userId" FROM "UserHomeMatches" WHERE "matchId" = :matchId
         UNION
         SELECT "userId" FROM "UserAwayMatches" WHERE "matchId" = :matchId
       ) p
       JOIN users u ON u.id = p."userId"
      WHERE COALESCE(u.provider, '') <> 'guest'`,
    { replacements: { matchId }, type: QueryTypes.SELECT }
  )) as Array<{ userId: string }>;
  return rows.map((r) => String(r.userId)).filter(Boolean);
}

/**
 * Team players who have not submitted stats yet.
 *
 * NOTE: a match_statistics row alone does NOT mean "submitted" —
 * recalculateMatchXPForCurrentState inserts zero rows for every
 * participant when the score is uploaded. A player counts as
 * submitted when stats_submitted_at is set (submit button), or —
 * for submissions made before that column existed — when any stat
 * field is non-zero or they have cast a vote in the match.
 */
export async function getPlayersWithoutStats(matchId: string): Promise<string[]> {
  const playerIds = await getMatchPlayerIds(matchId);
  if (playerIds.length === 0) return [];

  const submittedRows = (await sequelize.query(
    `SELECT DISTINCT user_id AS "userId" FROM match_statistics
      WHERE match_id = :matchId
        AND (
          stats_submitted_at IS NOT NULL
          OR goals > 0 OR assists > 0 OR clean_sheets > 0 OR penalties > 0
          OR free_kicks > 0 OR yellow_cards > 0 OR red_cards > 0
          OR defence > 0 OR impact > 0 OR minutes_played > 0 OR rating > 0
        )
     UNION
     SELECT DISTINCT "voterId" AS "userId" FROM "Votes" WHERE "matchId" = :matchId`,
    { replacements: { matchId }, type: QueryTypes.SELECT }
  )) as Array<{ userId: string }>;

  const submitted = new Set(submittedRows.map((r) => String(r.userId)));
  return playerIds.filter((id) => !submitted.has(id));
}

// ---------------------------------------------------------------------------
// Category helpers
// ---------------------------------------------------------------------------


/** User ids that already have a push-log row for this dedupe key (one query). */
async function alreadySentUserIds(userIds: string[], dedupeKey: string): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  try {
    const rows = await PushNotificationLog.findAll({
      where: { dedupe_key: dedupeKey, user_id: userIds } as any,
      attributes: ['user_id'],
    });
    return new Set(rows.map((r: any) => String(r.user_id)));
  } catch {
    // On error, fall through to the per-user dedupe in deliverPush.
    return new Set();
  }
}

/** Match reminder to confirmed players (excludes availability = unavailable). */
export async function notifyMatchReminder(match: PushMatch, kind: '24h' | '1h'): Promise<void> {
  try {
    if (!match?.id || match.archived || match.deleted) return;

    const playerIds = await getMatchPlayerIds(match.id);
    if (playerIds.length === 0) return;

    const unavailable = await MatchAvailability.findAll({
      where: { match_id: match.id, status: 'unavailable' },
      attributes: ['user_id'],
    });
    const unavailableIds = new Set(unavailable.map((a: any) => String(a.user_id)));

    const { title, body } = matchReminderCopy(match, kind);
    // Skip players already reminded (scheduler re-runs every minute
    // inside the window; previously each re-run did per-player
    // preference + dedupe-insert queries for everyone).
    const alreadySent = await alreadySentUserIds(playerIds, matchReminderDedupeKey(match, kind));
    for (const userId of playerIds) {
      if (unavailableIds.has(userId)) continue;
      if (alreadySent.has(userId)) continue;
      await sendPushToUser(userId, {
        category: 'match_reminders',
        type: kind === '24h' ? 'match_reminder_24h' : 'match_reminder_1h',
        title,
        body,
        dedupeKey: matchReminderDedupeKey(match, kind),
        matchId: match.id,
        data: {
          screen: 'match',
          matchId: match.id,
          leagueId: match.leagueId || '',
          url: `/match/${match.id}`,
        },
      });
    }
  } catch (err) {
    console.error(`[Push] notifyMatchReminder failed for match ${match?.id}:`, err);
  }
}

/** Stats/votes reminder to players who played but have not submitted yet. */
export async function notifyStatsReminder(match: PushMatch, stage: 1 | 2): Promise<void> {
  try {
    if (!match?.id || match.archived || match.deleted) return;

    const playerIds = await getPlayersWithoutStats(match.id);
    if (playerIds.length === 0) return;

    const { title, body } = statsReminderCopy(match, stage);
    const alreadySent = await alreadySentUserIds(playerIds, statsReminderDedupeKey(match.id, stage));
    for (const userId of playerIds) {
      if (alreadySent.has(userId)) continue;
      await sendPushToUser(userId, {
        category: 'stats_reminders',
        type: 'stats_reminder',
        title,
        body,
        dedupeKey: statsReminderDedupeKey(match.id, stage),
        matchId: match.id,
        data: {
          screen: 'match_stats',
          matchId: match.id,
          leagueId: match.leagueId || '',
          url: `/match/${match.id}`,
        },
      });
    }
  } catch (err) {
    console.error(`[Push] notifyStatsReminder failed for match ${match?.id}:`, err);
  }
}

export async function notifyAchievementUnlocked(
  userId: string,
  achievementId: string,
  achievementName: string,
  countAfter: number
): Promise<void> {
  const { title, body } = achievementCopy(achievementName);
  await sendPushToUser(userId, {
    category: 'achievements',
    type: 'achievement_unlocked',
    title,
    body,
    dedupeKey: achievementDedupeKey(achievementId, countAfter),
    data: { screen: 'rewards', url: '/rewards' },
  });
}

/**
 * XP tier milestone check.
 *
 * Baseline rule: the first time we ever check a user (no tier rows in
 * the push log), record every tier up to their current one silently —
 * existing players must not get a burst of "you reached Pro" pushes
 * for tiers they reached long ago. Afterwards, notify only when the
 * current tier exceeds the highest logged tier. If the achievements
 * preference is off, the baseline advances silently too, so turning
 * it back on later does not deliver stale milestone pushes.
 */
export async function checkTierMilestone(userId: string): Promise<void> {
  try {
    const user = await User.findByPk(userId, { attributes: ['id', 'xp'] });
    if (!user) return;

    const currentIndex = tierIndexForXp(Number(user.xp) || 0);

    const tierRows = await PushNotificationLog.findAll({
      where: { user_id: userId, type: 'tier_up' },
      attributes: ['dedupe_key'],
    });
    const loggedIndexes = tierRows
      .map((row: any) => XP_TIERS.findIndex((t) => tierDedupeKey(t.name) === row.dedupe_key))
      .filter((i: number) => i >= 0);
    const highestLogged = loggedIndexes.length > 0 ? Math.max(...loggedIndexes) : -1;

    if (currentIndex <= highestLogged) return;

    const recordSilently = async (upToIndex: number) => {
      for (let i = 0; i <= upToIndex; i++) {
        const { title, body } = tierCopy(XP_TIERS[i].name);
        try {
          await PushNotificationLog.create({
            user_id: userId,
            category: 'achievements',
            type: 'tier_up',
            dedupe_key: tierDedupeKey(XP_TIERS[i].name),
            title,
            body,
          });
        } catch (err) {
          if (!isUniqueViolation(err)) throw err;
        }
      }
    };

    const prefs = await getPreferences(userId);
    if (highestLogged === -1 || !prefs.achievements) {
      // First ever check (baseline) or category muted: record, don't notify.
      await recordSilently(currentIndex);
      return;
    }

    // Genuine tier-up: record any skipped intermediate tiers silently,
    // then notify for the tier actually reached.
    if (currentIndex - 1 > highestLogged) {
      await recordSilently(currentIndex - 1);
    }
    const tier = XP_TIERS[currentIndex];
    const { title, body } = tierCopy(tier.name);
    await sendPushToUser(userId, {
      category: 'achievements',
      type: 'tier_up',
      title,
      body,
      dedupeKey: tierDedupeKey(tier.name),
      data: { screen: 'rewards', url: '/rewards' },
    });
  } catch (err) {
    console.error(`[Push] checkTierMilestone failed for user ${userId}:`, err);
  }
}
