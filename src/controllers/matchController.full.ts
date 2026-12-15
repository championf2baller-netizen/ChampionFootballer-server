import { Context } from 'koa';
import models from '../models';
import sequelize from '../config/database';
import { QueryTypes, Op, fn, col } from 'sequelize';
import { v4 as uuidv4 } from 'uuid';
import { xpPointsTable } from '../utils/xpPointsTable';
import cache from '../utils/cache';
import { invalidateCache as invalidateMemoryCache } from '../middleware/memoryCache';
import { sendCaptainConfirmations, notifyCaptainConfirmed, notifyCaptainRevision } from '../modules/notifications';
import Season from '../models/Season';
import { checkAndCompleteLeagueAfterMatch, isLeagueLocked, invalidateLeagueCompletionCache } from '../utils/leagueCompletion';
import { calculateAndAwardXPAchievements } from '../utils/xpAchievementsEngine';
import { calculateAndSaveLeaguePlayerRanks } from '../services/leagueRankService';
import { notifyStatsReminder } from '../services/pushNotifications';
import { debugLog } from '../utils/debugLog';

const { Match, Vote, User, MatchStatistics, League, MatchGuest, MatchAvailability } = models;

const normalizeTeam = (t: any): 'home' | 'away' =>
  String(t).toLowerCase() === 'away' ? 'away' : 'home';

const MIN_TOTAL_PLAYERS_FOR_SCORE_UPLOAD = 8;
const MIN_REGISTERED_PLAYERS_FOR_SCORE_UPLOAD = 6;
const MIN_REGISTERED_PLAYERS_MESSAGE = 'A minimum of 6 registered players is required to choose teams';
const MIN_TOTAL_PLAYERS_FOR_SCORE_MESSAGE = 'A minimum of 8 total players (including at least 6 registered league players) is required before uploading match scores.';
const clampPercentage = (value: number): number => Math.max(0, Math.min(100, Math.round(value)));
const FINALIZED_MATCH_STATUSES = new Set(['RESULT_UPLOADED', 'RESULT_PUBLISHED']);

const isFinalizedMatchStatus = (status: unknown): boolean =>
  FINALIZED_MATCH_STATUSES.has(String(status || '').toUpperCase());

type TeamPredictionResult = {
  homeAvg: number;
  awayAvg: number;
  homeSum: number;
  awaySum: number;
  homeCount: number;
  awayCount: number;
  matchupPct: number;
  predicted: 'home' | 'away' | 'draw';
  predictedScore: string;
  playerAverages?: Record<string, { played: number; goals: number; avg: number }>;
};

const buildPredictionFromMatchupPct = (inputPct: number): Pick<TeamPredictionResult, 'matchupPct' | 'predicted' | 'predictedScore'> => {
  const matchupPct = clampPercentage(inputPct);
  const awayPct = 100 - matchupPct;
  const diff = Math.abs(matchupPct - awayPct);

  let predicted: 'home' | 'away' | 'draw' = 'draw';
  if (diff >= 6) {
    predicted = matchupPct > awayPct ? 'home' : 'away';
  }

  // Keep winner label and scoreline consistent:
  // if a side is predicted to win, score must not be a draw.
  const scoreGap = predicted === 'draw' ? 0 : (diff >= 25 ? 2 : 1);
  let predictedScore = '1 - 1';
  if (predicted === 'home') {
    predictedScore = scoreGap >= 2 ? '3 - 1' : scoreGap === 1 ? '2 - 1' : '1 - 1';
  } else if (predicted === 'away') {
    predictedScore = scoreGap >= 2 ? '1 - 3' : scoreGap === 1 ? '1 - 2' : '1 - 1';
  }

  return { matchupPct, predicted, predictedScore };
};

const getLeagueXPMap = async (
  leagueId: string,
  seasonId: string | null
): Promise<{ avgMap: Record<string, number>; leagueAvgXPValue: number }> => {
  const avgMap: Record<string, number> = {};

  // Aggregate canonical XP from match_statistics.xp_awarded and count all participated matches via union
  const xpQuery = `
    WITH user_matches AS (
      SELECT uhm."userId" AS user_id, uhm."matchId" AS match_id
      FROM "UserHomeMatches" uhm
      JOIN "Matches" m ON uhm."matchId" = m.id
      WHERE m."leagueId" = $1
        AND m.status IN ('RESULT_PUBLISHED', 'RESULT_UPLOADED')
        AND (m.deleted IS NULL OR m.deleted = false)
      UNION
      SELECT uam."userId" AS user_id, uam."matchId" AS match_id
      FROM "UserAwayMatches" uam
      JOIN "Matches" m ON uam."matchId" = m.id
      WHERE m."leagueId" = $1
        AND m.status IN ('RESULT_PUBLISHED', 'RESULT_UPLOADED')
        AND (m.deleted IS NULL OR m.deleted = false)
      UNION
      SELECT ms.user_id AS user_id, ms.match_id AS match_id
      FROM match_statistics ms
      JOIN "Matches" m ON ms.match_id = m.id
      WHERE m."leagueId" = $1
        AND m.status IN ('RESULT_PUBLISHED', 'RESULT_UPLOADED')
        AND (m.deleted IS NULL OR m.deleted = false)
    ),
    user_xp AS (
      SELECT ms.user_id, COALESCE(SUM(ms.xp_awarded), 0) AS total_xp
      FROM match_statistics ms
      JOIN "Matches" m ON ms.match_id = m.id
      WHERE m."leagueId" = $1
        AND m.status IN ('RESULT_PUBLISHED', 'RESULT_UPLOADED')
        AND (m.deleted IS NULL OR m.deleted = false)
      GROUP BY ms.user_id
    )
    SELECT
      um.user_id,
      COALESCE(ux.total_xp, 0) AS total_xp,
      COUNT(DISTINCT um.match_id) AS match_count
    FROM user_matches um
    LEFT JOIN user_xp ux ON um.user_id = ux.user_id
    GROUP BY um.user_id, ux.total_xp
  `;

  const xpRows = await sequelize.query<{
    user_id: string;
    total_xp: number | string;
    match_count: number | string;
  }>(xpQuery, { bind: [leagueId], type: QueryTypes.SELECT });

  const nonZeroAvgValues: number[] = [];

  xpRows.forEach((row) => {
    const uid = String(row.user_id);
    const totalXP = Number(row.total_xp) || 0;
    const matchCount = Number(row.match_count) || 0;
    const avgVal = matchCount > 0 ? Math.floor(((totalXP / matchCount) + 1e-9) * 100) / 100 : 0;
    avgMap[uid] = avgVal;
    if (avgVal > 0) {
      nonZeroAvgValues.push(avgVal);
    }
  });

  let leagueAvgXPValue = 0;
  if (nonZeroAvgValues.length > 0) {
    const sum = nonZeroAvgValues.reduce((a, b) => a + b, 0);
    leagueAvgXPValue = Math.floor(((sum / nonZeroAvgValues.length) + 1e-9) * 100) / 100;
  }

  return { avgMap, leagueAvgXPValue };
};

export const calculateMatchupPrediction = async (
  leagueId: string | null,
  seasonId: string | null,
  homePlayerIds: string[],
  awayPlayerIds: string[],
  matchId?: string | null,
  customRemoved?: { home?: string[]; away?: string[] } | null
): Promise<TeamPredictionResult> => {
  let resolvedSeasonId = seasonId;
  let resolvedLeagueId = leagueId;
  let matchRow: any = null;

  if (matchId) {
    try {
      matchRow = await Match.findByPk(matchId, {
        attributes: ['id', 'seasonId', 'leagueId', 'removed']
      });
      if (matchRow) {
        if (!resolvedSeasonId) resolvedSeasonId = matchRow.seasonId;
        if (!resolvedLeagueId) resolvedLeagueId = matchRow.leagueId;
      }
    } catch (e) {
      console.warn('[calculateMatchupPrediction] match lookup error:', e);
    }
  }

  if (!resolvedSeasonId && resolvedLeagueId) {
    try {
      const activeSeason = await Season.findOne({
        where: { leagueId: resolvedLeagueId, isActive: true },
        attributes: ['id']
      });
      if (activeSeason) resolvedSeasonId = activeSeason.id;
    } catch (e) {
      console.warn('[calculateMatchupPrediction] active season lookup error:', e);
    }
  }

  const removedObj = customRemoved || matchRow?.removed || { home: [], away: [] };
  const removedHome = new Set((removedObj.home || []).map(String));
  const removedAway = new Set((removedObj.away || []).map(String));
  const homeRemovedIds: string[] = Array.from(new Set<string>((removedObj.home || []).map(String).filter(Boolean)));
  const awayRemovedIds: string[] = Array.from(new Set<string>((removedObj.away || []).map(String).filter(Boolean)));

  const activeHomeIds = (homePlayerIds || []).map(String).filter(id => id && !removedHome.has(id));
  const activeAwayIds = (awayPlayerIds || []).map(String).filter(id => id && !removedAway.has(id));

  // Count guests if matchId is provided
  let homeGuestsCount = 0;
  let awayGuestsCount = 0;
  if (matchId) {
    try {
      const guests = await MatchGuest.findAll({ where: { matchId } });
      guests.forEach((g: any) => {
        if (normalizeTeam(g.team) === 'home') {
          homeGuestsCount++;
        } else {
          awayGuestsCount++;
        }
      });
    } catch (e) {
      console.warn('[calculateMatchupPrediction] guests lookup error:', e);
    }
  }

  const homeCount = activeHomeIds.length + homeGuestsCount;
  const awayCount = activeAwayIds.length + awayGuestsCount;

  if (homeCount === 0 && awayCount === 0) {
    return {
      homeAvg: 0,
      awayAvg: 0,
      homeSum: 0,
      awaySum: 0,
      homeCount: 0,
      awayCount: 0,
      matchupPct: 50,
      predicted: 'draw',
      predictedScore: '0 - 0',
    };
  }

  const allPlayerIds: string[] = Array.from(new Set<string>([...activeHomeIds, ...activeAwayIds, ...homeRemovedIds, ...awayRemovedIds]));
  const playerAvgMap: Record<string, number> = {};
  const playerDetailsMap: Record<string, { played: number; goals: number; avg: number }> = {};
  for (const uid of allPlayerIds) {
    playerDetailsMap[uid] = { played: 0, goals: 0, avg: 0 };
  }

  if (resolvedSeasonId && allPlayerIds.length > 0) {
    try {
      const last5Stats = await sequelize.query<{
        user_id: string;
        played: number | string;
        goals: number | string;
      }>(
        `WITH player_matches AS (
          SELECT uhm."userId"::text as user_id, m.id::text as match_id, m.date as match_date, m."createdAt" as match_created
          FROM "UserHomeMatches" uhm
          JOIN "Matches" m ON uhm."matchId"::text = m.id::text
          WHERE m."seasonId"::text = :seasonId::text
            AND (m.deleted IS NULL OR m.deleted = false)
            AND m.status IN ('RESULT_PUBLISHED', 'RESULT_UPLOADED')
            AND (:currentMatchId IS NULL OR m.id::text != :currentMatchId::text)
            AND uhm."userId"::text IN (:allPlayerIds)
          UNION
          SELECT uam."userId"::text as user_id, m.id::text as match_id, m.date as match_date, m."createdAt" as match_created
          FROM "UserAwayMatches" uam
          JOIN "Matches" m ON uam."matchId"::text = m.id::text
          WHERE m."seasonId"::text = :seasonId::text
            AND (m.deleted IS NULL OR m.deleted = false)
            AND m.status IN ('RESULT_PUBLISHED', 'RESULT_UPLOADED')
            AND (:currentMatchId IS NULL OR m.id::text != :currentMatchId::text)
            AND uam."userId"::text IN (:allPlayerIds)
          UNION
          SELECT ms.user_id::text as user_id, m.id::text as match_id, m.date as match_date, m."createdAt" as match_created
          FROM "match_statistics" ms
          JOIN "Matches" m ON ms.match_id::text = m.id::text
          WHERE m."seasonId"::text = :seasonId::text
            AND (m.deleted IS NULL OR m.deleted = false)
            AND m.status IN ('RESULT_PUBLISHED', 'RESULT_UPLOADED')
            AND (:currentMatchId IS NULL OR m.id::text != :currentMatchId::text)
            AND ms.user_id::text IN (:allPlayerIds)
        ),
        ranked_matches AS (
          SELECT 
            pm.user_id,
            pm.match_id,
            ROW_NUMBER() OVER (
              PARTITION BY pm.user_id 
              ORDER BY pm.match_date DESC, pm.match_created DESC
            ) as rn
          FROM player_matches pm
        ),
        last_5_matches AS (
          SELECT user_id, match_id
          FROM ranked_matches
          WHERE rn <= 5
        )
        SELECT 
          l5.user_id,
          COUNT(l5.match_id)::int as played,
          COALESCE(SUM(ms.goals), 0)::int as goals
        FROM last_5_matches l5
        LEFT JOIN "match_statistics" ms 
          ON ms.user_id::text = l5.user_id AND ms.match_id::text = l5.match_id
        GROUP BY l5.user_id;`,
        {
          replacements: {
            seasonId: resolvedSeasonId,
            allPlayerIds,
            currentMatchId: matchId || null
          },
          type: QueryTypes.SELECT
        }
      );

      for (const row of last5Stats) {
        const uid = String(row.user_id);
        const played = Number(row.played) || 0;
        const goals = Number(row.goals) || 0;
        const avg = played > 0 ? (goals / played) : 0;
        playerAvgMap[uid] = avg;
        playerDetailsMap[uid] = { played, goals, avg: Math.round(avg * 100) / 100 };
      }
    } catch (queryErr) {
      console.error('[calculateMatchupPrediction] Error fetching last 5 match stats:', queryErr);
    }
  }

  // Calculate Home Team Sum
  let homeSum = 0;
  for (const id of activeHomeIds) {
    homeSum += (playerAvgMap[id] || 0);
  }
  // When a player with 0 avg leaves Home team, deduct 1
  for (const id of homeRemovedIds) {
    const avg = playerAvgMap[id] || 0;
    if (avg === 0) {
      homeSum -= 1;
    }
  }
  homeSum = Math.max(0, homeSum);

  // Calculate Away Team Sum
  let awaySum = 0;
  for (const id of activeAwayIds) {
    awaySum += (playerAvgMap[id] || 0);
  }
  // When a player with 0 avg leaves Away team, deduct 1
  for (const id of awayRemovedIds) {
    const avg = playerAvgMap[id] || 0;
    if (avg === 0) {
      awaySum -= 1;
    }
  }
  awaySum = Math.max(0, awaySum);

  const homePredictedScore = Math.round(homeSum);
  const awayPredictedScore = Math.round(awaySum);
  const predictedScore = `${homePredictedScore} - ${awayPredictedScore}`;

  let predicted: 'home' | 'away' | 'draw' = 'draw';
  if (homePredictedScore > awayPredictedScore) {
    predicted = 'home';
  } else if (awayPredictedScore > homePredictedScore) {
    predicted = 'away';
  } else {
    predicted = 'draw';
  }

  let matchupPct = 50;
  const totalGoals = homeSum + awaySum;
  if (totalGoals > 0) {
    matchupPct = Math.round((homeSum / totalGoals) * 100);
  } else {
    const totalCount = homeCount + awayCount;
    if (totalCount > 0) {
      matchupPct = Math.round((homeCount / totalCount) * 100);
    } else {
      matchupPct = 50;
    }
  }
  matchupPct = Math.max(0, Math.min(100, matchupPct));

  const homeAvg = homeCount > 0 ? (homeSum / homeCount) : 0;
  const awayAvg = awayCount > 0 ? (awaySum / awayCount) : 0;

  return {
    homeAvg,
    awayAvg,
    homeSum: Math.round(homeSum * 100) / 100,
    awaySum: Math.round(awaySum * 100) / 100,
    homeCount,
    awayCount,
    matchupPct,
    predicted,
    predictedScore,
    playerAverages: playerDetailsMap,
  };
};

export const validateScoreVsPlayerStats = async (
  matchId: string,
  newHomeGoals?: number | null,
  newAwayGoals?: number | null
): Promise<string | null> => {
  const hasHomeUpdate = typeof newHomeGoals === 'number' && !Number.isNaN(newHomeGoals);
  const hasAwayUpdate = typeof newAwayGoals === 'number' && !Number.isNaN(newAwayGoals);

  if (!hasHomeUpdate && !hasAwayUpdate) return null;

  const match = await Match.findByPk(matchId, {
    include: [
      { model: User, as: 'homeTeamUsers', attributes: ['id'] },
      { model: User, as: 'awayTeamUsers', attributes: ['id'] },
      { model: MatchGuest, as: 'guestPlayers', attributes: ['id', 'team'] }
    ]
  });

  if (!match) return null;

  const stats = await MatchStatistics.findAll({
    where: { match_id: matchId }
  });

  if (!stats || stats.length === 0) return null;

  const homeUserIds = new Set(((match as any).homeTeamUsers || []).map((u: any) => String(u.id)));
  const awayUserIds = new Set(((match as any).awayTeamUsers || []).map((u: any) => String(u.id)));
  const homeGuestIds = new Set(((match as any).guestPlayers || []).filter((g: any) => String(g.team).toLowerCase() === 'home').map((g: any) => String(g.id)));
  const awayGuestIds = new Set(((match as any).guestPlayers || []).filter((g: any) => String(g.team).toLowerCase() === 'away').map((g: any) => String(g.id)));

  let homePlayerGoalsSum = 0;
  let homeMaxIndividualGoals = 0;

  let awayPlayerGoalsSum = 0;
  let awayMaxIndividualGoals = 0;

  for (const s of stats) {
    const uid = String(s.user_id || (s as any).userId || '').trim();
    const g = Number(s.goals || 0);
    if (g <= 0) continue;

    const isHome = homeUserIds.has(uid) || homeGuestIds.has(uid);
    const isAway = awayUserIds.has(uid) || awayGuestIds.has(uid);

    if (isHome) {
      homePlayerGoalsSum += g;
      if (g > homeMaxIndividualGoals) homeMaxIndividualGoals = g;
    } else if (isAway) {
      awayPlayerGoalsSum += g;
      if (g > awayMaxIndividualGoals) awayMaxIndividualGoals = g;
    } else {
      homePlayerGoalsSum += g;
    }
  }

  // Check Home Goals validation
  if (hasHomeUpdate && newHomeGoals! >= 0) {
    if (newHomeGoals === 0 && homePlayerGoalsSum > 0) {
      return `Home team players have recorded ${homePlayerGoalsSum} goal(s). Please remove or decrease player goals before setting team score to 0.`;
    }
    if (newHomeGoals! < homePlayerGoalsSum) {
      return `Home team players have logged ${homePlayerGoalsSum} total goal(s), which exceeds team score (${newHomeGoals}). Please reduce player goals first.`;
    }
    if (newHomeGoals! < homeMaxIndividualGoals) {
      return `A home team player has ${homeMaxIndividualGoals} individual goal(s), which exceeds team score (${newHomeGoals}). Please reduce player goals first.`;
    }
  }

  // Check Away Goals validation
  if (hasAwayUpdate && newAwayGoals! >= 0) {
    if (newAwayGoals === 0 && awayPlayerGoalsSum > 0) {
      return `Away team players have recorded ${awayPlayerGoalsSum} goal(s). Please remove or decrease player goals before setting team score to 0.`;
    }
    if (newAwayGoals! < awayPlayerGoalsSum) {
      return `Away team players have logged ${awayPlayerGoalsSum} total goal(s), which exceeds team score (${newAwayGoals}). Please reduce player goals first.`;
    }
    if (newAwayGoals! < awayMaxIndividualGoals) {
      return `An away team player has ${awayMaxIndividualGoals} individual goal(s), which exceeds team score (${newAwayGoals}). Please reduce player goals first.`;
    }
  }

  return null;
};

const buildPredictionFromAverages = (
  homeAvg: number,
  awayAvg: number,
  homeSum: number,
  awaySum: number,
  homeCount: number,
  awayCount: number
): TeamPredictionResult => {
  const totalAvg = homeAvg + awayAvg;
  const rawHomePct = totalAvg > 0 ? (homeAvg / totalAvg) * 100 : 50;
  const matchupPct = totalAvg > 0 ? Math.round(Math.max(0, Math.min(100, rawHomePct))) : 50;
  const prediction = buildPredictionFromMatchupPct(matchupPct);

  return {
    homeAvg,
    awayAvg,
    homeSum,
    awaySum,
    homeCount,
    awayCount,
    matchupPct: prediction.matchupPct,
    predicted: prediction.predicted,
    predictedScore: prediction.predictedScore,
  };
};

const getMatchPlayerCounts = async (matchId: string): Promise<{ registeredPlayers: number; totalPlayers: number }> => {
  const homeTeamUserIds = await sequelize.query<{ userId: string }>(
    `SELECT DISTINCT "userId" FROM "UserHomeMatches" WHERE "matchId" = $1`,
    { bind: [matchId], type: QueryTypes.SELECT }
  );
  const awayTeamUserIds = await sequelize.query<{ userId: string }>(
    `SELECT DISTINCT "userId" FROM "UserAwayMatches" WHERE "matchId" = $1`,
    { bind: [matchId], type: QueryTypes.SELECT }
  );
  const guestCount = await MatchGuest.count({ where: { matchId } });
  const registeredPlayers = new Set<string>([
    ...homeTeamUserIds.map((u) => String(u.userId)),
    ...awayTeamUserIds.map((u) => String(u.userId)),
  ]).size;
  return { registeredPlayers, totalPlayers: registeredPlayers + guestCount };
};

const getScoreUploadValidationMessage = (registeredPlayers: number, totalPlayers: number): string | null => {
  if (registeredPlayers < MIN_REGISTERED_PLAYERS_FOR_SCORE_UPLOAD) {
    return MIN_REGISTERED_PLAYERS_MESSAGE;
  }
  if (totalPlayers < MIN_TOTAL_PLAYERS_FOR_SCORE_UPLOAD) {
    return MIN_TOTAL_PLAYERS_FOR_SCORE_MESSAGE;
  }
  return null;
};

// CREATE MATCH - Always assigns to active season
export const createMatch = async (ctx: Context) => {
  if (!ctx.state.user?.userId) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  const {
    leagueId,
    date,
    start,
    end,
    location,
    homeTeamName,
    awayTeamName,
    homeTeamImage,
    awayTeamImage,
    notes
  } = ctx.request.body as any;

  if (!leagueId) {
    ctx.throw(400, 'leagueId is required');
    return;
  }

  if (!date || !start || !end) {
    ctx.throw(400, 'date, start and end times are required');
    return;
  }

  try {
    // Find the active season for this league
    const activeSeason = await Season.findOne({
      where: {
        leagueId,
        isActive: true
      }
    });

    if (!activeSeason) {
      ctx.throw(400, 'No active season found for this league. Please create a season first.');
      return;
    }

    console.log(`📅 Creating match for league ${leagueId} in active season ${activeSeason.id} (Season ${activeSeason.seasonNumber})`);

    // Create match with seasonId from active season
    const match = await Match.create({
      id: uuidv4(),
      leagueId,
      seasonId: activeSeason.id, // 🔥 Always use active season
      date: new Date(date),
      start: new Date(start),
      end: new Date(end),
      location: location || '',
      homeTeamName: (() => {
        const str = (homeTeamName && typeof homeTeamName === 'string') ? homeTeamName.trim() : '';
        return str || 'Home Team';
      })(),
      awayTeamName: (() => {
        const str = (awayTeamName && typeof awayTeamName === 'string') ? awayTeamName.trim() : '';
        return str || 'Away Team';
      })(),
      homeTeamImage: homeTeamImage || null,
      awayTeamImage: awayTeamImage || null,
      notes: notes || null,
      status: 'SCHEDULED',
      homeTeamGoals: 0,
      awayTeamGoals: 0
    });

    console.log(`✅ Match created: ${match.id} in Season ${activeSeason.seasonNumber}`);

    // Clear caches
    try {
      cache.clearPattern(`league_${leagueId}`);
      cache.clearPattern(`matches_league_${leagueId}`);
    } catch (e) {
      console.warn('Cache clear failed', e);
    }

    ctx.status = 201;
    ctx.body = {
      success: true,
      match: {
        id: match.id,
        leagueId: match.leagueId,
        seasonId: match.seasonId,
        date: match.date,
        start: match.start,
        end: match.end,
        location: match.location,
        homeTeamName: match.homeTeamName,
        awayTeamName: match.awayTeamName,
        homeTeamImage: match.homeTeamImage,
        awayTeamImage: match.awayTeamImage,
        notes: match.notes,
        status: match.status
      },
      message: `Match created in Season ${activeSeason.seasonNumber}`
    };
  } catch (err) {
    console.error('Create match error:', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to create match' };
  }
};

const normalizePlayerOrGuestId = (value: string): string => {
  const v = String(value || '').trim();
  if (v.startsWith('guest-')) return v.slice(6);
  return v;
};

// Resolve player or guest ID to user ID
async function resolveTargetUserIdForMatch(playerOrGuestId: string, matchId: string): Promise<string> {
  const normalizedId = normalizePlayerOrGuestId(playerOrGuestId);
  const existingUser = await User.findByPk(normalizedId);
  if (existingUser) return String(existingUser.id);

  const guest = await (models as any).MatchGuest.findOne({ where: { id: normalizedId, matchId } });
  if (!guest) {
    throw new Error('Player not found');
  }

  const guestMirror = await User.findOne({ where: { provider: 'guest', providerId: String(guest.id) } });
  if (guestMirror) return String(guestMirror.id);

  const email = `guest_${guest.id}@guest.local`;
  const firstName = String((guest as any).firstName || 'Guest');
  const lastName = String((guest as any).lastName || 'Player');
  const created = await User.create({
    email,
    firstName,
    lastName,
    password: `guest:${String(guest.id)}`,
    provider: 'guest',
    providerId: String(guest.id),
  } as any);
  return String(created.id);
}

async function getMatchGuestMirrorMaps(matchId: string): Promise<{
  mirrorToDisplay: Map<string, string>;
  displayToMirror: Map<string, string>;
}> {
  const mirrorToDisplay = new Map<string, string>();
  const displayToMirror = new Map<string, string>();

  const guests = await (models as any).MatchGuest.findAll({
    where: { matchId },
    attributes: ['id']
  });
  const guestIds = (guests || []).map((g: any) => String(g.id));
  if (!guestIds.length) return { mirrorToDisplay, displayToMirror };

  const guestMirrors = await User.findAll({
    where: {
      provider: 'guest',
      providerId: { [Op.in]: guestIds }
    },
    attributes: ['id', 'providerId']
  } as any);

  (guestMirrors || []).forEach((u: any) => {
    const mirrorId = String(u.id);
    const providerId = String(u.providerId || '');
    if (!providerId) return;
    const displayId = `guest-${providerId}`;
    mirrorToDisplay.set(mirrorId, displayId);
    // Accept both prefixed and raw guest IDs from client payloads.
    displayToMirror.set(displayId, mirrorId);
    displayToMirror.set(providerId, mirrorId);
  });

  return { mirrorToDisplay, displayToMirror };
}

async function getPlayerTeamForMatch(userId: string, matchId: string): Promise<'home' | 'away' | null> {
  const uid = String(userId);
  const homeTeamUserIds = await sequelize.query<{ userId: string }>(
    `SELECT DISTINCT "userId" FROM "UserHomeMatches" WHERE "matchId" = $1`,
    { bind: [matchId], type: QueryTypes.SELECT }
  );
  const awayTeamUserIds = await sequelize.query<{ userId: string }>(
    `SELECT DISTINCT "userId" FROM "UserAwayMatches" WHERE "matchId" = $1`,
    { bind: [matchId], type: QueryTypes.SELECT }
  );

  if (homeTeamUserIds.some(u => String(u.userId) === uid)) return 'home';
  if (awayTeamUserIds.some(u => String(u.userId) === uid)) return 'away';

  // Also check match_player_layouts
  try {
    const layout = await sequelize.query<{ team: string }>(
      `SELECT team FROM match_player_layouts WHERE "matchId" = $1 AND "userId" = $2 LIMIT 1`,
      { bind: [matchId, uid], type: QueryTypes.SELECT }
    );
    if (layout.length > 0 && layout[0].team) {
      const t = String(layout[0].team).toLowerCase();
      if (t === 'home' || t === 'away') return t as 'home' | 'away';
    }
  } catch {}

  const user = await User.findByPk(uid, { attributes: ['id', 'provider', 'providerId'] } as any);
  const provider = String((user as any)?.provider || '');
  const providerId = String((user as any)?.providerId || '');
  if (provider === 'guest' && providerId) {
    const guest = await (models as any).MatchGuest.findOne({
      where: { id: providerId, matchId },
      attributes: ['id', 'team']
    });
    if (guest) return normalizeTeam((guest as any).team);
  }

  // Also check direct guest ID
  try {
    const directGuest = await (models as any).MatchGuest.findOne({
      where: { id: uid, matchId },
      attributes: ['id', 'team']
    });
    if (directGuest) return normalizeTeam((directGuest as any).team);
  } catch {}

  return null;
}

async function getTeamResultForUserInMatch(
  userId: string,
  matchId: string,
  homeGoals: number,
  awayGoals: number
): Promise<'win' | 'draw' | 'lose' | null> {
  const team = await getPlayerTeamForMatch(userId, matchId);
  if (!team) return null;
  if (homeGoals === awayGoals) return 'draw';
  if (team === 'home') return homeGoals > awayGoals ? 'win' : 'lose';
  if (team === 'away') return awayGoals > homeGoals ? 'win' : 'lose';
  return null;
}

// Pure XP computation for one player in one match. Extracted so the exact
// same math can be unit-tested; recalculateMatchXPForCurrentState feeds it
// bulk-loaded data. Behaviour is identical to the previous inline version.
export function computeMatchXpAward(input: {
  teamResult: 'win' | 'draw' | 'lose' | null;
  goals: number;
  assists: number;
  cleanSheets: number;
  motmVoteCount: number;
  isMotmWinner: boolean;
  isDefensivePick: boolean;
  isMentalityPick: boolean;
}): number {
  const { teamResult } = input;
  let nextAwarded = 0;
  if (teamResult === 'win') nextAwarded += xpPointsTable.winningTeam;
  else if (teamResult === 'draw') nextAwarded += xpPointsTable.draw;
  else if (teamResult === 'lose') nextAwarded += xpPointsTable.losingTeam;

  if (teamResult) {
    nextAwarded += input.goals * (teamResult === 'win' ? xpPointsTable.goal.win : xpPointsTable.goal.lose);
    nextAwarded += input.assists * (teamResult === 'win' ? xpPointsTable.assist.win : xpPointsTable.assist.lose);
    nextAwarded += input.cleanSheets * xpPointsTable.cleanSheet;
    nextAwarded += input.motmVoteCount * (teamResult === 'win' ? xpPointsTable.motmVote.win : xpPointsTable.motmVote.lose);
    if (input.isMotmWinner) {
      nextAwarded += teamResult === 'win' ? xpPointsTable.motm.win : xpPointsTable.motm.lose;
    }
    if (input.isDefensivePick) {
      nextAwarded += teamResult === 'win' ? xpPointsTable.defensiveImpact.win : xpPointsTable.defensiveImpact.lose;
    }
    if (input.isMentalityPick) {
      nextAwarded += teamResult === 'win' ? xpPointsTable.mentality.win : xpPointsTable.mentality.lose;
    }
  }

  return Math.max(0, Math.round(nextAwarded));
}

// Run async work over items with bounded concurrency, preserving order of
// completion-independent side effects (each item is independent).
async function runWithConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++];
      await fn(current);
    }
  });
  await Promise.all(workers);
}

// Recompute canonical XP for this match from current stats + votes + captain picks.
// This keeps users.xp and match_statistics.xp_awarded in sync whenever votes/scores change.
// Synchronous and immediate, exactly as before — but bulk-loaded and
// bulk-written instead of hundreds of sequential per-player queries.
export async function recalculateMatchXPForCurrentState(matchId: string, ensureUserIds: Array<string | null | undefined> = []): Promise<void> {
  const participantIds = new Set<string>(
    ensureUserIds
      .map((v) => String(v || '').trim())
      .filter(Boolean)
  );

  // Bulk-load everything needed in parallel (previously ~6 sequential
  // queries here, then 2-5 more per player inside the loop).
  const [homeTeamUserIds, awayTeamUserIds, layoutUsers, existingStatsUsers, matchGuests, match] = await Promise.all([
    sequelize.query<{ userId: string }>(
      `SELECT DISTINCT "userId" FROM "UserHomeMatches" WHERE "matchId" = $1`,
      { bind: [matchId], type: QueryTypes.SELECT }
    ),
    sequelize.query<{ userId: string }>(
      `SELECT DISTINCT "userId" FROM "UserAwayMatches" WHERE "matchId" = $1`,
      { bind: [matchId], type: QueryTypes.SELECT }
    ),
    sequelize.query<{ userId: string; team: string }>(
      `SELECT "userId", team FROM match_player_layouts WHERE "matchId" = $1`,
      { bind: [matchId], type: QueryTypes.SELECT }
    ).catch(() => [] as Array<{ userId: string; team: string }>),
    sequelize.query<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM match_statistics WHERE match_id = $1`,
      { bind: [matchId], type: QueryTypes.SELECT }
    ).catch(() => [] as Array<{ user_id: string }>),
    MatchGuest.findAll({ where: { matchId }, attributes: ['id', 'team'] as any }),
    Match.findByPk(matchId, {
      attributes: [
        'id',
        'leagueId',
        'status',
        'homeTeamGoals',
        'awayTeamGoals',
        'homeDefensiveImpactId',
        'awayDefensiveImpactId',
        'homeMentalityId',
        'awayMentalityId'
      ]
    }),
  ]);

  const homeIds = new Set(homeTeamUserIds.map((u) => String(u.userId)));
  const awayIds = new Set(awayTeamUserIds.map((u) => String(u.userId)));
  homeIds.forEach((id) => participantIds.add(id));
  awayIds.forEach((id) => participantIds.add(id));
  layoutUsers.forEach((u) => participantIds.add(String(u.userId)));
  existingStatsUsers.forEach((u) => participantIds.add(String(u.user_id)));

  // Guest mirror users (also needed for team resolution below)
  const guestTeamById = new Map<string, string>();
  (matchGuests || []).forEach((g: any) => {
    const gid = String(g?.id || '').trim();
    if (gid) guestTeamById.set(gid, normalizeTeam(g?.team));
  });
  const guestIds = Array.from(guestTeamById.keys());
  const mirrorTeamByUserId = new Map<string, string>();
  if (guestIds.length > 0) {
    const guestMirrors = await User.findAll({
      where: {
        provider: 'guest',
        providerId: { [Op.in]: guestIds }
      } as any,
      attributes: ['id', 'providerId']
    } as any);
    (guestMirrors || []).forEach((u: any) => {
      const id = String(u?.id || '').trim();
      if (!id) return;
      participantIds.add(id);
      const team = guestTeamById.get(String(u?.providerId || ''));
      if (team) mirrorTeamByUserId.set(id, team);
    });
  }

  // Ensure match_statistics records exist for all match participants &
  // voted players — one bulk insert instead of one query per participant.
  const participantList = Array.from(participantIds);
  if (participantList.length > 0) {
    try {
      const valuesSql = participantList
        .map((_, i) => `(gen_random_uuid(), $1, $${i + 2}, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, NOW(), NOW())`)
        .join(', ');
      await sequelize.query(
        `INSERT INTO match_statistics (
           id, match_id, user_id, goals, assists, clean_sheets, penalties,
           free_kicks, yellow_cards, red_cards, defence, impact, minutes_played,
           rating, xp_awarded, created_at, updated_at
         )
         VALUES ${valuesSql}
         ON CONFLICT (user_id, match_id) DO NOTHING`,
        { bind: [matchId, ...participantList] }
      );
    } catch (insertErr) {
      // Fall back to per-row inserts so one bad id cannot block the rest,
      // exactly as the previous implementation behaved.
      for (const uid of participantList) {
        try {
          await sequelize.query(
            `INSERT INTO match_statistics (
               id, match_id, user_id, goals, assists, clean_sheets, penalties,
               free_kicks, yellow_cards, red_cards, defence, impact, minutes_played,
               rating, xp_awarded, created_at, updated_at
             )
             VALUES (
               gen_random_uuid(), :matchId, :userId, 0, 0, 0, 0,
               0, 0, 0, 0, 0, 0,
               0, 0, NOW(), NOW()
             )
             ON CONFLICT (user_id, match_id) DO NOTHING`,
            { replacements: { matchId, userId: uid } }
          );
        } catch (rowErr) {
          console.error(`Failed to ensure match_statistics row for user ${uid} in match ${matchId}:`, rowErr);
        }
      }
      void insertErr;
    }
  }

  if (!match) return;

  const isFinalized =
    FINALIZED_MATCH_STATUSES.has(String(match.status || '')) ||
    (match.homeTeamGoals !== null && match.homeTeamGoals !== undefined &&
     match.awayTeamGoals !== null && match.awayTeamGoals !== undefined &&
     String(match.status || '').toUpperCase() !== 'SCHEDULED');

  if (!isFinalized) {
    return;
  }

  const homeGoals = Number(match.homeTeamGoals || 0);
  const awayGoals = Number(match.awayTeamGoals || 0);

  const [statsRows, allVotes] = await Promise.all([
    sequelize.query<{
      user_id: string;
      goals: number;
      assists: number;
      clean_sheets: number;
      xp_awarded: number;
    }>(
      `SELECT
         user_id,
         COALESCE(goals, 0) AS goals,
         COALESCE(assists, 0) AS assists,
         COALESCE(clean_sheets, 0) AS clean_sheets,
         COALESCE(xp_awarded, 0) AS xp_awarded
       FROM match_statistics
       WHERE match_id = $1`,
      { bind: [matchId], type: QueryTypes.SELECT }
    ),
    sequelize.query<{ votedForId: string; category: string | null }>(
      `SELECT "votedForId", category FROM "Votes" WHERE "matchId" = $1`,
      { bind: [matchId], type: QueryTypes.SELECT }
    ),
  ]);

  if (!statsRows.length) return;

  const motmVotes = allVotes.filter((v) => v.category === null || v.category === 'motm');
  const defenceVotes = allVotes.filter((v) => v.category === 'defence');
  const influenceVotes = allVotes.filter((v) => v.category === 'influence' || v.category === 'mentality');

  // Batch-resolve every voted-for / captain-pick id in a few queries
  // instead of 1-3 queries per vote. Semantics match
  // resolveTargetUserIdForMatch: existing user -> itself; guest in this
  // match -> its mirror user (created if missing); otherwise unresolved.
  const rawIdsToResolve = new Set<string>();
  [...motmVotes, ...defenceVotes, ...influenceVotes].forEach((v) => {
    const vid = String(v.votedForId || '').trim();
    if (vid) rawIdsToResolve.add(vid);
  });
  [
    (match as any).homeDefensiveImpactId,
    (match as any).awayDefensiveImpactId,
    (match as any).homeMentalityId,
    (match as any).awayMentalityId,
  ].forEach((id) => {
    const raw = String(id || '').trim();
    if (raw) rawIdsToResolve.add(raw);
  });

  const resolvedByRawId = new Map<string, string | null>();
  if (rawIdsToResolve.size > 0) {
    const normalizedIds = Array.from(new Set(Array.from(rawIdsToResolve).map(normalizePlayerOrGuestId)));
    const [existingUsers, guestsForResolve] = await Promise.all([
      User.findAll({ where: { id: { [Op.in]: normalizedIds } } as any, attributes: ['id'] } as any)
        .catch(() => [] as any[]),
      (models as any).MatchGuest.findAll({
        where: { id: { [Op.in]: normalizedIds }, matchId },
        attributes: ['id', 'firstName', 'lastName']
      }).catch(() => [] as any[]),
    ]);
    const existingUserIds = new Set((existingUsers || []).map((u: any) => String(u.id)));
    const guestById = new Map<string, any>((guestsForResolve || []).map((g: any) => [String(g.id), g]));
    const guestIdsToMirror = Array.from(guestById.keys()).filter((gid) => !existingUserIds.has(gid));
    const mirrorByGuestId = new Map<string, string>();
    if (guestIdsToMirror.length > 0) {
      const mirrors = await User.findAll({
        where: { provider: 'guest', providerId: { [Op.in]: guestIdsToMirror } } as any,
        attributes: ['id', 'providerId']
      } as any);
      (mirrors || []).forEach((u: any) => mirrorByGuestId.set(String(u.providerId), String(u.id)));
    }
    for (const raw of rawIdsToResolve) {
      const normalizedId = normalizePlayerOrGuestId(raw);
      if (existingUserIds.has(normalizedId)) {
        resolvedByRawId.set(raw, normalizedId);
        continue;
      }
      const guest = guestById.get(normalizedId);
      if (!guest) {
        resolvedByRawId.set(raw, null);
        continue;
      }
      const existingMirror = mirrorByGuestId.get(normalizedId);
      if (existingMirror) {
        resolvedByRawId.set(raw, existingMirror);
        continue;
      }
      // Rare: create the guest mirror exactly as resolveTargetUserIdForMatch did.
      try {
        const created = await User.create({
          email: `guest_${guest.id}@guest.local`,
          firstName: String(guest.firstName || 'Guest'),
          lastName: String(guest.lastName || 'Player'),
          password: `guest:${String(guest.id)}`,
          provider: 'guest',
          providerId: String(guest.id),
        } as any);
        resolvedByRawId.set(raw, String(created.id));
      } catch {
        resolvedByRawId.set(raw, null);
      }
    }
  }
  const resolveId = (raw: string): string | null => resolvedByRawId.get(raw) ?? null;

  const voteCountByPlayer: Record<string, number> = {};
  for (const v of motmVotes) {
    const vid = String(v.votedForId || '').trim();
    if (!vid) continue;
    const resolvedVid = resolveId(vid) || vid;
    voteCountByPlayer[resolvedVid] = (voteCountByPlayer[resolvedVid] || 0) + 1;
  }

  // Same tie-break behavior everywhere: highest votes, then lexical user id.
  const motmSorted = Object.entries(voteCountByPlayer).sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return String(a[0]).localeCompare(String(b[0]));
  });
  const motmWinnerId = motmSorted.length > 0 && motmSorted[0][1] > 0 ? String(motmSorted[0][0]) : null;

  const buildPickSet = (votes: Array<{ votedForId: string }>): Set<string> => {
    const set = new Set<string>();
    for (const v of votes) {
      if (!v.votedForId) continue;
      const vid = String(v.votedForId).trim();
      if (!vid) continue;
      set.add(vid);
      const resolvedVid = resolveId(vid);
      if (resolvedVid) set.add(resolvedVid);
    }
    return set;
  };

  const defenceVotedSet = buildPickSet(defenceVotes);
  if (defenceVotedSet.size === 0) {
    [(match as any).homeDefensiveImpactId, (match as any).awayDefensiveImpactId].forEach((id) => {
      const raw = String(id || '').trim();
      if (!raw) return;
      defenceVotedSet.add(raw);
      const resolved = resolveId(raw);
      if (resolved) defenceVotedSet.add(resolved);
    });
  }

  const influenceVotedSet = buildPickSet(influenceVotes);
  if (influenceVotedSet.size === 0) {
    [(match as any).homeMentalityId, (match as any).awayMentalityId].forEach((id) => {
      const raw = String(id || '').trim();
      if (!raw) return;
      influenceVotedSet.add(raw);
      const resolved = resolveId(raw);
      if (resolved) influenceVotedSet.add(resolved);
    });
  }

  // Team lookup from bulk-loaded data, same precedence as
  // getPlayerTeamForMatch: home list, away list, layout, guest mirror,
  // direct guest id.
  const layoutTeamByUserId = new Map<string, string>();
  layoutUsers.forEach((u) => {
    const t = String(u.team || '').toLowerCase();
    if (t === 'home' || t === 'away') layoutTeamByUserId.set(String(u.userId), t);
  });
  const teamForUser = (userId: string): 'home' | 'away' | null => {
    if (homeIds.has(userId)) return 'home';
    if (awayIds.has(userId)) return 'away';
    const layoutTeam = layoutTeamByUserId.get(userId);
    if (layoutTeam === 'home' || layoutTeam === 'away') return layoutTeam;
    const mirrorTeam = mirrorTeamByUserId.get(userId);
    if (mirrorTeam === 'home' || mirrorTeam === 'away') return mirrorTeam;
    const directGuestTeam = guestTeamById.get(userId);
    if (directGuestTeam === 'home' || directGuestTeam === 'away') return directGuestTeam;
    return null;
  };
  const teamResultForUser = (userId: string): 'win' | 'draw' | 'lose' | null => {
    const team = teamForUser(userId);
    if (!team) return null;
    if (homeGoals === awayGoals) return 'draw';
    if (team === 'home') return homeGoals > awayGoals ? 'win' : 'lose';
    return awayGoals > homeGoals ? 'win' : 'lose';
  };

  // Compute every player's new award in memory first.
  interface AwardChange {
    userId: string;
    prevAwarded: number;
    nextAwarded: number;
    action: 'update' | 'zero' | 'delete' | 'none';
  }
  const changes: AwardChange[] = [];
  for (const row of statsRows) {
    const userId = String(row.user_id);
    const goals = Math.max(0, Number(row.goals) || 0);
    const assists = Math.max(0, Number(row.assists) || 0);
    const cleanSheets = Math.max(0, Number(row.clean_sheets) || 0);
    const prevAwarded = Math.max(0, Number(row.xp_awarded) || 0);
    const teamResult = teamResultForUser(userId);

    const nextAwarded = computeMatchXpAward({
      teamResult,
      goals,
      assists,
      cleanSheets,
      motmVoteCount: voteCountByPlayer[userId] || 0,
      isMotmWinner: !!motmWinnerId && motmWinnerId === userId,
      isDefensivePick: defenceVotedSet.has(userId),
      isMentalityPick: influenceVotedSet.has(userId),
    });

    if (nextAwarded === prevAwarded && teamResult) {
      changes.push({ userId, prevAwarded, nextAwarded, action: 'none' });
    } else if (!teamResult) {
      changes.push({
        userId,
        prevAwarded,
        nextAwarded,
        action: goals === 0 && assists === 0 ? 'delete' : 'zero',
      });
    } else {
      changes.push({ userId, prevAwarded, nextAwarded, action: 'update' });
    }
  }

  const tx = await sequelize.transaction();
  try {
    const updates = changes.filter((c) => c.action === 'update');
    const zeroes = changes.filter((c) => c.action === 'zero');
    const deletes = changes.filter((c) => c.action === 'delete');

    if (updates.length > 0) {
      const valuesSql = updates.map((_, i) => `($${i * 2 + 2}::uuid, $${i * 2 + 3}::int)`).join(', ');
      const bind: any[] = [matchId];
      updates.forEach((c) => bind.push(c.userId, c.nextAwarded));
      await sequelize.query(
        `UPDATE match_statistics ms
            SET xp_awarded = v.xp, updated_at = NOW()
           FROM (VALUES ${valuesSql}) AS v(user_id, xp)
          WHERE ms.match_id = $1 AND ms.user_id = v.user_id`,
        { bind, transaction: tx }
      );
    }
    if (zeroes.length > 0) {
      await sequelize.query(
        `UPDATE match_statistics SET xp_awarded = 0, updated_at = NOW()
          WHERE match_id = $1 AND user_id IN (:userIds)`,
        { replacements: { matchId, userIds: zeroes.map((c) => c.userId) }, transaction: tx }
      );
    }
    if (deletes.length > 0) {
      await sequelize.query(
        `DELETE FROM match_statistics WHERE match_id = $1 AND user_id IN (:userIds)`,
        { replacements: { matchId, userIds: deletes.map((c) => c.userId) }, transaction: tx }
      );
    }

    // Apply XP deltas to users.xp. Lock all affected user rows in one
    // query (ordered to avoid deadlocks), compute clamped totals in JS
    // exactly as before, then one bulk update.
    const deltaChanges = changes.filter((c) => c.action !== 'none');
    if (deltaChanges.length > 0) {
      const userRows = await sequelize.query<{ id: string; xp: number }>(
        `SELECT id, xp FROM users WHERE id IN (:userIds) ORDER BY id FOR UPDATE`,
        {
          replacements: { userIds: deltaChanges.map((c) => c.userId) },
          type: QueryTypes.SELECT,
          transaction: tx,
        }
      );
      const currentXpByUser = new Map(userRows.map((r) => [String(r.id), Math.max(0, Number(r.xp) || 0)]));
      const userUpdates: Array<{ userId: string; finalXP: number }> = [];
      for (const c of deltaChanges) {
        if (!currentXpByUser.has(c.userId)) continue;
        const currentXP = currentXpByUser.get(c.userId)!;
        const delta = c.nextAwarded - c.prevAwarded;
        const finalXP = Math.max(0, currentXP + delta);
        if (finalXP !== currentXP) {
          userUpdates.push({ userId: c.userId, finalXP });
          debugLog(`⚡ Awarded XP to user ${c.userId}: prev=${c.prevAwarded}, next=${c.nextAwarded}, delta=${delta}, currentXP=${currentXP} -> newXP=${finalXP}`);
        }
      }
      if (userUpdates.length > 0) {
        const valuesSql = userUpdates.map((_, i) => `($${i * 2 + 1}::uuid, $${i * 2 + 2}::int)`).join(', ');
        const bind: any[] = [];
        userUpdates.forEach((u) => bind.push(u.userId, u.finalXP));
        await sequelize.query(
          `UPDATE users u
              SET xp = v.xp, "updatedAt" = NOW()
             FROM (VALUES ${valuesSql}) AS v(id, xp)
            WHERE u.id = v.id`,
          { bind, transaction: tx }
        );
      }
    }

    await tx.commit();
  } catch (err) {
    await tx.rollback();
    throw err;
  }

  // Automatically sync achievements & award badges for all participants.
  // Same synchronous completion as before, but players run with bounded
  // concurrency instead of one-after-another.
  await runWithConcurrency(statsRows, 5, async (row) => {
    const uid = String(row.user_id);
    try {
      await calculateAndAwardXPAchievements(uid, match.leagueId);
    } catch (achErr) {
      console.error(`Failed to sync achievements for user ${uid} after match XP recalculation:`, achErr);
    }
  });

  // Invalidate caches so updated XP shows immediately — scoped to this
  // league and its members instead of wiping every user's entries.
  // League members are included because their 'all leagues' career /
  // trophy / achievements aggregates contain this league's data.
  const affectedUserIds = new Set<string>(statsRows.map((r) => String(r.user_id)));
  if (match.leagueId) {
    try {
      const memberRows = await sequelize.query<{ userId: string }>(
        `SELECT "userId" FROM "LeagueMember" WHERE "leagueId" = $1`,
        { bind: [match.leagueId], type: QueryTypes.SELECT }
      );
      memberRows.forEach((r) => affectedUserIds.add(String(r.userId)));
    } catch {}
  }
  for (const row of statsRows) {
    const uid = String(row.user_id);
    try {
      cache.del(`auth_data_${uid}_ultra_fast`);
      cache.del(`auth_status_${uid}_fast`);
      cache.del(`user_leagues_${uid}`);
      cache.del(`user_achievements_${uid}`);
      cache.del(`user_global_stats_${uid}`);
      cache.clearPattern(`player_trophies_${uid}`);
    } catch {}
  }
  cache.del(`match_${matchId}`);
  if (match.leagueId) {
    cache.clearPattern(`league_${match.leagueId}`);
    cache.clearPattern(`matches_league_${match.leagueId}`);
  }
  const leagueIdStr = match.leagueId ? String(match.leagueId) : '';
  const scopedPrefixes = ['trophy_room_', 'career_dashboard_', 'player_profile_', 'achievements:'];
  cache.clearWhere((key) => {
    if (key.startsWith('leaderboard_')) {
      // League leaderboards for this league + global ('all') leaderboards
      return (leagueIdStr !== '' && key.includes(leagueIdStr)) || key.includes('_all_');
    }
    if (!scopedPrefixes.some((prefix) => key.startsWith(prefix))) return false;
    if (leagueIdStr !== '' && key.includes(leagueIdStr)) return true;
    for (const uid of affectedUserIds) {
      if (key.includes(uid)) return true;
    }
    return false;
  });
  // Response-cache (memoryCache) entries embed league/player ids in the
  // path or query, so the same scoping applies there.
  try {
    if (leagueIdStr) invalidateMemoryCache(leagueIdStr);
    for (const row of statsRows) {
      invalidateMemoryCache(String(row.user_id));
    }
  } catch {}
}
// Vote for MOTM
export const voteForMotm = async (ctx: Context) => {
  const currentVoterId = ctx.state.user?.userId || ctx.state.user?.id;
  if (!currentVoterId) {
    ctx.throw(401, 'Unauthorized');
    return;
  }
  const matchId = ctx.params.id;
  const { votedForId } = ctx.request.body as { votedForId?: string | null };

  // Check if the league is locked (completed for more than 24 hours)
  const match = await Match.findByPk(matchId, { attributes: ['id', 'leagueId'] });
  if (match?.leagueId) {
    const lockStatus = await isLeagueLocked(match.leagueId);
    if (lockStatus.locked) {
      ctx.throw(403, 'This league has been completed for over 24 hours. Points are now locked and cannot be updated.');
      return;
    }
  }

  const isRemoving = !votedForId ||
    votedForId === 'none' ||
    votedForId === 'clear' ||
    votedForId === 'null' ||
    (typeof votedForId === 'string' && votedForId.trim() === '');

  // Get old vote to calculate XP delta for previous voted player
  const oldVote = await Vote.findOne({ where: { matchId, voterId: currentVoterId, category: { [Op.or]: ['motm', null] } } });
  const oldVotedForId = oldVote?.votedForId ? String(oldVote.votedForId) : null;

  if (isRemoving) {
    // Removing vote
    await Vote.destroy({ where: { matchId, voterId: currentVoterId, category: { [Op.or]: ['motm', null] } } });
    try {
      await recalculateMatchXPForCurrentState(matchId, [oldVotedForId].filter(Boolean) as string[]);
    } catch (recalcErr) {
      console.error('Could not recalculate match XP after vote removal:', recalcErr);
    }

    // Sync match.manOfTheMatchVotes in Matches table
    try {
      const remainingVotes = await Vote.findAll({
        where: { matchId, category: { [Op.or]: ['motm', null] } },
        attributes: ['voterId', 'votedForId'],
        raw: true
      });
      const motmMap: Record<string, string> = {};
      remainingVotes.forEach((v: any) => {
        if (v.voterId && v.votedForId) {
          motmMap[String(v.voterId)] = String(v.votedForId);
        }
      });
      await Match.update({ manOfTheMatchVotes: motmMap }, { where: { id: matchId } });
    } catch (syncErr) {
      console.error('Could not sync match.manOfTheMatchVotes on removal:', syncErr);
    }

    try { 
      cache.clearPattern(`match_votes_${matchId}_`); 
      cache.clearPattern(`match_${matchId}`);
      cache.clearPattern('match_');
      cache.clearPattern('matches_');
      cache.clearPattern('user_');
      cache.clearPattern('leaderboard');
      if (match?.leagueId) {
        cache.clearPattern(`league_${match.leagueId}`);
      }
      cache.clearPattern('league_');
    } catch { }
    ctx.status = 200;
    ctx.body = { success: true, message: 'Vote removed.' };
    return;
  }

  // Resolve incoming selected target (supports regular users + guests).
  let targetUserId: string | null = null;
  try {
    targetUserId = await resolveTargetUserIdForMatch(String(votedForId), matchId);
  } catch {
    ctx.throw(400, 'Selected player is invalid for this match.');
    return;
  }

  const targetTeam = await getPlayerTeamForMatch(targetUserId, matchId);
  if (!targetTeam) {
    ctx.throw(400, 'Selected player is not part of this match.');
    return;
  }
  if (String(currentVoterId) === String(targetUserId)) {
    ctx.throw(400, 'You cannot vote for yourself.');
    return;
  }

  // Update or create vote
  await Vote.destroy({ where: { matchId, voterId: currentVoterId, category: { [Op.or]: ['motm', null] } } });
  if (!targetUserId) {
    ctx.throw(400, 'Selected player is invalid for this match.');
    return;
  }

  await Vote.create({ matchId, voterId: currentVoterId, votedForId: targetUserId, category: 'motm' });
  console.log(`🗳️ MOTM Vote created - voterId: ${currentVoterId}, votedForId: ${targetUserId}, matchId: ${matchId}`);

  // Recalculate canonical XP for match, updating match_statistics.xp_awarded and users.xp for both old and new voted players
  try {
    await recalculateMatchXPForCurrentState(matchId, [oldVotedForId, targetUserId].filter(Boolean) as string[]);
  } catch (recalcErr) {
    console.error('Could not recalculate match XP after vote submit/change:', recalcErr);
  }

  // Sync match.manOfTheMatchVotes in Matches table
  try {
    const allVotes = await Vote.findAll({
      where: { matchId, category: { [Op.or]: ['motm', null] } },
      attributes: ['voterId', 'votedForId'],
      raw: true
    });
    const motmMap: Record<string, string> = {};
    allVotes.forEach((v: any) => {
      if (v.voterId && v.votedForId) {
        motmMap[String(v.voterId)] = String(v.votedForId);
      }
    });
    await Match.update({ manOfTheMatchVotes: motmMap }, { where: { id: matchId } });
  } catch (syncErr) {
    console.error('Could not sync match.manOfTheMatchVotes on create/update:', syncErr);
  }

  // Disabled by product request:
  // do not generate notifications that reveal who a user selected as MOTM.

  try {
    cache.clearPattern(`match_votes_${matchId}_`);
    cache.clearPattern(`match_${matchId}`);
    cache.clearPattern('match_');
    cache.clearPattern('user_');
    cache.clearPattern('leaderboard');
    if (match?.leagueId) {
      cache.clearPattern(`league_${match.leagueId}`);
    }
    cache.clearPattern('league_');
    cache.clearPattern('matches_');
    cache.clearPattern('achievements:');
  } catch { }

  ctx.status = 200;
  ctx.body = { success: true, message: 'Vote recorded successfully' };
};

// Set match availability
export const setMatchAvailability = async (ctx: Context) => {
  if (!ctx.state.user?.userId) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  const { matchId } = ctx.params;
  const userId = ctx.state.user.userId;
  const body = ctx.request.body as { available?: boolean | string };

  // Check for action in query params first (client sends ?action=available or ?action=unavailable)
  const actionQuery = ctx.query.action as string | undefined;

  // Handle both query param and body
  let available: boolean;
  if (actionQuery) {
    // Query param takes precedence
    available = actionQuery.toLowerCase() === 'available';
  } else if (typeof body.available === 'boolean') {
    available = body.available;
  } else if (typeof body.available === 'string') {
    available = body.available.toLowerCase() === 'true' || body.available.toLowerCase() === 'available';
  } else {
    // Default to true if nothing provided
    available = true;
  }

  try {
    const match = await Match.findByPk(matchId);
    if (!match || Boolean((match as any).deleted)) {
      ctx.throw(404, 'Match not found');
      return;
    }

    const [availability, created] = await MatchAvailability.findOrCreate({
      where: { match_id: matchId, user_id: userId },
      defaults: { match_id: matchId, user_id: userId, status: available ? 'available' : 'unavailable' }
    });

    if (!created) {
      const updateData: any = { status: available ? 'available' : 'unavailable' };
      // Keep acceptance order accurate: when user marks available, refresh created_at as acceptance time.
      if (available) updateData.created_at = new Date();
      await availability.update(updateData);
    }

    // Invalidate match caches
    try {
      cache.del(`match_${matchId}`);
      if (match.leagueId) {
        cache.clearPattern(`league_${match.leagueId}`);
        cache.clearPattern(`matches_league_${match.leagueId}`);
      }
    } catch (cacheErr) {
      console.error('Failed to invalidate match cache after setting availability:', cacheErr);
    }

    const updatedRecords = await MatchAvailability.findAll({
      where: { match_id: matchId, status: ['available', 'unavailable'] }
    });
    const respondedUserIds = Array.from(new Set<string>(updatedRecords.map((a: any) => String(a.user_id))));
    const availabilityUsersData = respondedUserIds.length > 0
      ? await User.findAll({
        where: { id: { [Op.in]: respondedUserIds } },
        attributes: ['id', 'firstName', 'lastName', 'profilePicture', 'shirtNumber']
      })
      : [];
    const userMap = new Map(availabilityUsersData.map((u: any) => [u.id, u.toJSON()]));
    const availableUsers: any[] = [];
    const unavailableUsers: any[] = [];
    updatedRecords.forEach((a: any) => {
      const uData = userMap.get(a.user_id);
      if (uData) {
        if (a.status === 'available') availableUsers.push(uData);
        else if (a.status === 'unavailable') unavailableUsers.push(uData);
      }
    });

    const updatedMatch = {
      ...match.toJSON(),
      availableUsers,
      unavailableUsers
    };

    ctx.body = { success: true, message: 'Availability updated', available, match: updatedMatch };
  } catch (err) {
    console.error('Set availability error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to set availability' };
  }
};

// Update match goals
export const updateMatchGoals = async (ctx: Context) => {
  const { matchId } = ctx.params;
  const { homeTeamGoals, awayTeamGoals } = ctx.request.body as { homeTeamGoals?: number; awayTeamGoals?: number };

  if (!ctx.state.user) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  try {
    const match = await Match.findByPk(matchId, {
      include: [{ model: League, as: 'league', include: [{ model: User, as: 'administeredLeagues', attributes: ['id'] }] }]
    });

    if (!match || Boolean((match as any).deleted)) {
      ctx.throw(404, 'Match not found');
      return;
    }

    if (Boolean((match as any).deleted)) {
      ctx.body = {
        success: true,
        message: 'Match already deleted'
      };
      return;
    }

    const isAdmin = (match as any).league?.administeredLeagues?.some((a: any) => String(a.id) === String(ctx.state.user.userId));
    if (!isAdmin) {
      ctx.throw(403, 'Only league admins can update goals');
      return;
    }

    const { registeredPlayers, totalPlayers } = await getMatchPlayerCounts(matchId);
    const validationMessage = getScoreUploadValidationMessage(registeredPlayers, totalPlayers);
    if (validationMessage) {
      ctx.status = 400;
      ctx.body = { success: false, message: validationMessage };
      return;
    }

    const scoreStatsValidationMsg = await validateScoreVsPlayerStats(matchId, homeTeamGoals, awayTeamGoals);
    if (scoreStatsValidationMsg) {
      ctx.status = 400;
      ctx.body = { success: false, message: scoreStatsValidationMsg };
      return;
    }

    const updateData: any = {};
    if (typeof homeTeamGoals === 'number') updateData.homeTeamGoals = homeTeamGoals;
    if (typeof awayTeamGoals === 'number') updateData.awayTeamGoals = awayTeamGoals;

    // Admin-submitted results are published immediately — no captain confirmation required
    const wasAlreadyPublished = match.status === 'RESULT_PUBLISHED';
    updateData.status = 'RESULT_PUBLISHED';
    updateData.resultPublishedAt = new Date();

    await match.update(updateData);
    console.log(`✅ Admin published result for match ${matchId} — status set to RESULT_PUBLISHED`);

    // Push: first stats/votes reminder to players who haven't submitted yet.
    // Fire-and-forget — never block or fail the score upload.
    if (!wasAlreadyPublished) {
      void notifyStatsReminder(match as any, 1).catch((err) =>
        console.error('Stats reminder push failed after score upload:', err)
      );
    }

    try {
      await recalculateMatchXPForCurrentState(matchId);
    } catch (recalcErr) {
      console.error('Could not recalculate match XP after score update:', recalcErr);
    }

    if (match.leagueId) {
      try {
        await Promise.all([
          calculateAndSaveLeaguePlayerRanks(match.leagueId, match.seasonId || null, matchId),
          ...(match.seasonId ? [calculateAndSaveLeaguePlayerRanks(match.leagueId, null, matchId)] : []),
        ]);
      } catch (rankErr) {
        console.error('Failed to update league player ranks after score update:', rankErr);
      }
    }

    // Send informational notification to captains (optional, no longer gates the result)
    try {
      console.log('📧 Sending captain confirmation notifications for match:', matchId);
      await sendCaptainConfirmations(match, (match as any).league);
      console.log('✅ Captain notifications sent successfully');
    } catch (notifErr) {
      console.error('❌ Failed to send captain notifications:', notifErr);
    }

    // Check if this match completion triggers season/league completion
    try {
      const completionResult = await checkAndCompleteLeagueAfterMatch(matchId);
      if (completionResult.seasonCompleted) {
        console.log(`🏆 Season completed after match ${matchId}!`);
      }
      if (completionResult.leagueCompleted) {
        console.log(`🏆🏆 League completed after match ${matchId}!`);
      }
    } catch (completionErr) {
      console.error('Failed to check league completion:', completionErr);
    }

    // Invalidate match caches
    try {
      cache.del(`match_${matchId}`);
      if (match.leagueId) {
        cache.clearPattern(`league_${match.leagueId}`);
        cache.clearPattern(`matches_league_${match.leagueId}`);
      }
      cache.clearPattern('leaderboard_');
      cache.clearPattern('trophy_room_');
      cache.clearPattern('achievements:');
      cache.clearPattern('career_dashboard_');
      cache.clearPattern('player_profile_');
      invalidateMemoryCache('/leaderboard');
      invalidateMemoryCache('/leagues');
      invalidateMemoryCache('/matches');
    } catch (cacheErr) {
      console.error('Failed to invalidate match cache after goals update:', cacheErr);
    }

    ctx.body = {
      success: true,
      match: {
        id: match.id,
        homeTeamGoals: match.homeTeamGoals,
        awayTeamGoals: match.awayTeamGoals,
        status: match.status
      }
    };
  } catch (err) {
    console.error('Update goals error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to update goals' };
  }
};

// Update match note
export const updateMatchNote = async (ctx: Context) => {
  const { matchId } = ctx.params;
  const { note } = ctx.request.body as { note?: string };

  if (!ctx.state.user) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  try {
    const match = await Match.findByPk(matchId);
    if (!match) {
      ctx.throw(404, 'Match not found');
      return;
    }

    await match.update({ notes: note || null } as any);

    // Invalidate match caches
    try {
      cache.del(`match_${matchId}`);
      if (match.leagueId) {
        cache.clearPattern(`league_${match.leagueId}`);
        cache.clearPattern(`matches_league_${match.leagueId}`);
      }
    } catch (cacheErr) {
      console.error('Failed to invalidate match cache after note update:', cacheErr);
    }

    ctx.body = {
      success: true,
      match: { id: match.id, note: (match as any).note }
    };
  } catch (err) {
    console.error('Update note error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to update note' };
  }
};

// Confirm match result (for captains)
export const confirmMatchResult = async (ctx: Context) => {
  const { matchId } = ctx.params;

  if (!ctx.state.user) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  const userId = String(ctx.state.user.userId);

  console.log(`🔔 confirmMatchResult called — matchId: ${matchId}, userId: ${userId}`);

  try {
    const match = await Match.findByPk(matchId, {
      include: [{ model: League, as: 'league', attributes: ['id', 'name'] }]
    });

    if (!match) {
      console.warn(`❌ Match ${matchId} not found`);
      ctx.status = 404;
      ctx.body = { success: false, message: 'Match not found' };
      return;
    }

    // Check if user is a captain (use String() for safe comparison)
    const isHomeCaptain = String(match.homeCaptainId || '') === userId;
    const isAwayCaptain = String(match.awayCaptainId || '') === userId;

    console.log(`   homeCaptainId: ${match.homeCaptainId} (${typeof match.homeCaptainId})`);
    console.log(`   awayCaptainId: ${match.awayCaptainId} (${typeof match.awayCaptainId})`);
    console.log(`   userId: ${userId} — isHome: ${isHomeCaptain}, isAway: ${isAwayCaptain}`);

    if (!isHomeCaptain && !isAwayCaptain) {
      console.warn(`❌ User ${userId} is not a captain of match ${matchId}`);
      ctx.status = 403;
      ctx.body = { success: false, message: 'Only team captains can confirm results' };
      return;
    }

    // Handle rejection / revision suggestion
    const body = ctx.request.body as any;
    const decision = body?.decision;

    if (decision === 'NO') {
      const sugHome = parseInt(String(body?.suggestedHomeGoals), 10);
      const sugAway = parseInt(String(body?.suggestedAwayGoals), 10);

      const revisionData: any = {
        status: 'REVISION_REQUESTED',
        suggestedByCaptainId: userId,
      };
      if (Number.isFinite(sugHome) && sugHome >= 0) revisionData.suggestedHomeGoals = sugHome;
      if (Number.isFinite(sugAway) && sugAway >= 0) revisionData.suggestedAwayGoals = sugAway;

      await match.update(revisionData);
      console.log(`❌ Captain ${userId} rejected result for match ${matchId} — suggested ${sugHome}-${sugAway}`);

      // Notify league admins about the revision
      try {
        await notifyCaptainRevision(match, userId, sugHome, sugAway);
        console.log(`📨 Admin notified about revision for match ${matchId}`);
      } catch (notifErr) {
        console.error('Failed to send revision notification:', notifErr);
      }

      ctx.body = {
        success: true,
        message: 'Revision suggestion submitted',
        confirmed: false,
        bothConfirmed: false,
        match: {
          id: match.id,
          status: 'REVISION_REQUESTED',
          homeCaptainConfirmed: match.homeCaptainConfirmed,
          awayCaptainConfirmed: match.awayCaptainConfirmed,
        },
      };
      return;
    }

    // Update confirmation status
    const updateData: any = {};
    if (isHomeCaptain) {
      updateData.homeCaptainConfirmed = true;
      console.log(`✅ Home captain ${userId} confirmed result for match ${matchId}`);
    }
    if (isAwayCaptain) {
      updateData.awayCaptainConfirmed = true;
      console.log(`✅ Away captain ${userId} confirmed result for match ${matchId}`);
    }

    await match.update(updateData);

    // Check if both captains have confirmed
    const bothConfirmed =
      (isHomeCaptain ? true : match.homeCaptainConfirmed) &&
      (isAwayCaptain ? true : match.awayCaptainConfirmed);

    console.log(`🔍 Captain confirmation check for match ${matchId}:`);
    console.log(`   isHomeCaptain: ${isHomeCaptain}, isAwayCaptain: ${isAwayCaptain}`);
    console.log(`   homeCaptainConfirmed: ${match.homeCaptainConfirmed}, awayCaptainConfirmed: ${match.awayCaptainConfirmed}`);
    console.log(`   bothConfirmed: ${bothConfirmed}`);

    if (bothConfirmed) {
      const wasAlreadyPublished = match.status === 'RESULT_PUBLISHED';
      // Update match status to RESULT_PUBLISHED
      await match.update({
        status: 'RESULT_PUBLISHED',
        resultPublishedAt: new Date()
      });
      console.log(`🎉 Both captains confirmed - Match ${matchId} status updated to RESULT_PUBLISHED`);

      // Push: first stats/votes reminder to players who haven't submitted yet.
      if (!wasAlreadyPublished) {
        void notifyStatsReminder(match as any, 1).catch((err) =>
          console.error('Stats reminder push failed after result confirmation:', err)
        );
      }

      // NOTE: XP is now awarded IMMEDIATELY when stats are submitted (in submitMatchStats)
      // NO MORE XP awarding here to prevent DOUBLE XP
      console.log(`ℹ️ XP already awarded during stats submission - skipping here to prevent double XP`);

      if (match.leagueId) {
        try {
          await Promise.all([
            calculateAndSaveLeaguePlayerRanks(match.leagueId, match.seasonId || null, matchId),
            ...(match.seasonId ? [calculateAndSaveLeaguePlayerRanks(match.leagueId, null, matchId)] : []),
          ]);
        } catch (rankErr) {
          console.error('Failed to update league player ranks on captain confirmation:', rankErr);
        }
      }

      // Send confirmation notification to the captain who just confirmed
      try {
        await notifyCaptainConfirmed(match, userId);
      } catch (notifErr) {
        console.error('Failed to send confirmation notification:', notifErr);
      }

      // Check if this match completion triggers season/league completion
      try {
        const completionResult = await checkAndCompleteLeagueAfterMatch(matchId);
        if (completionResult.seasonCompleted) {
          console.log(`🏆 Season completed after match ${matchId}!`);
        }
        if (completionResult.leagueCompleted) {
          console.log(`🏆🏆 League completed after match ${matchId}! League marked as inactive.`);
        }
      } catch (completionErr) {
        console.error('Failed to check league completion:', completionErr);
      }
    }

    // Invalidate match caches
    try {
      cache.del(`match_${matchId}`);
      if (match.leagueId) {
        cache.clearPattern(`league_${match.leagueId}`);
        cache.clearPattern(`matches_league_${match.leagueId}`);
      }
    } catch (cacheErr) {
      console.error('Failed to invalidate match cache after confirm result:', cacheErr);
    }

    ctx.body = {
      success: true,
      message: bothConfirmed ? 'Result confirmed by both captains' : 'Result confirmed',
      confirmed: true,
      bothConfirmed,
      match: {
        id: match.id,
        status: match.status,
        homeCaptainConfirmed: match.homeCaptainConfirmed,
        awayCaptainConfirmed: match.awayCaptainConfirmed
      }
    };
  } catch (err) {
    console.error('Confirm result error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to confirm result' };
  }
};

// Get stats window for match
export const getStatsWindow = async (ctx: Context) => {
  const { matchId } = ctx.params;

  if (!ctx.state.user) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  try {
    const statsWindow = await MatchStatistics.findAll({
      where: { match_id: matchId },
      include: [{ model: User, as: 'user', attributes: ['id', 'firstName', 'lastName', 'profilePicture', 'position'] }]
    });

    ctx.body = {
      success: true,
      stats: statsWindow.map(s => ({
        userId: s.user_id,
        goals: s.goals,
        assists: s.assists,
        cleanSheets: s.cleanSheets,
        user: (s as any).user
      }))
    };
  } catch (err) {
    console.error('Get stats window error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to fetch stats' };
  }
};

// Submit match stats
export const submitMatchStats = async (ctx: Context) => {
  const { matchId } = ctx.params;
  const body = ctx.request.body as any;

  if (!ctx.state.user) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  // Handle both single stats object and array of stats
  // Frontend sends single object: { playerId?, goals, assists, ... }
  // Or array: [{ playerId, goals, assists, ... }]
  let statsArray: Array<any>;

  if (Array.isArray(body.stats)) {
    // Legacy format: { stats: [...] }
    statsArray = body.stats;
  } else if (Array.isArray(body)) {
    // Array format: [...]
    statsArray = body;
  } else if (body.playerId || body.goals !== undefined) {
    // Single object format: { playerId, goals, assists, ... }
    // If no playerId, it's the current user submitting their own stats
    statsArray = [body];
  } else {
    ctx.throw(400, 'Invalid stats format');
    return;
  }

  try {
    const match = await Match.findByPk(matchId, {
      include: [{ model: League, as: 'league', include: [{ model: User, as: 'administeredLeagues', attributes: ['id'] }] }]
    });

    if (!match) {
      ctx.throw(404, 'Match not found');
      return;
    }

    // Check if the league is locked (completed for more than 24 hours)
    if (match.leagueId) {
      const lockStatus = await isLeagueLocked(match.leagueId);
      if (lockStatus.locked) {
        ctx.throw(403, 'This league has been completed for over 24 hours. Points are now locked and stats cannot be updated.');
        return;
      }
    }

    const isAdmin = (match as any).league?.administeredLeagues?.some((a: any) => String(a.id) === String(ctx.state.user.userId));

    if (!isAdmin) {
      const season = await Season.findByPk(match.seasonId || undefined);
      if (season && !season.isActive) {
        ctx.status = 403;
        ctx.body = {
          success: false,
          message: 'league is complete you are no able to add new stats. Please contact admin to update stats.'
        };
        return;
      }
    }

    // Allow both admins and players to submit their own stats
    const currentUserId = String(ctx.state.user.userId);

    if (!isAdmin) {
      const homeUsers = await (match as any).getHomeTeamUsers();
      const awayUsers = await (match as any).getAwayTeamUsers();
      const isInMatch = homeUsers.some((u: any) => String(u.id) === currentUserId) ||
        awayUsers.some((u: any) => String(u.id) === currentUserId);
      if (!isInMatch) {
        ctx.status = 403;
        ctx.body = {
          success: false,
          message: 'You are not added in this match.'
        };
        return;
      }
    }

    console.log(`📊 Stats submission - Request body:`, JSON.stringify(statsArray, null, 2));

    for (const stat of statsArray) {
      // Determine target user: if playerId provided, use it; otherwise use current user
      const targetPlayerId = stat.playerId || currentUserId;
      const userId = await resolveTargetUserIdForMatch(targetPlayerId, matchId);

      // Enforce team goals limit if match score is set (e.g. 0:0 score enforces 0 goals max)
      const homeTeamUsers = await (match as any).getHomeTeamUsers();
      const isHomeUser = homeTeamUsers.some((u: any) => String(u.id) === String(userId));
      const teamGoalsCap = isHomeUser
        ? (match.homeTeamGoals !== null && match.homeTeamGoals !== undefined ? Math.max(0, Number(match.homeTeamGoals)) : null)
        : (match.awayTeamGoals !== null && match.awayTeamGoals !== undefined ? Math.max(0, Number(match.awayTeamGoals)) : null);

      let safeGoals = Math.max(0, Number(stat.goals) || 0);
      let safeAssists = Math.max(0, Number(stat.assists) || 0);

      const MAX_GOALS_EXCEEDED_MESSAGE = `The maximum number of goals has already been recorded by the players. You cannot add more goals than the total match goals.
If you believe the score is incorrect, please contact the League Admin.`;

      if (teamGoalsCap !== null) {
        if (safeGoals > teamGoalsCap) {
          ctx.status = 400;
          ctx.body = {
            success: false,
            message: MAX_GOALS_EXCEEDED_MESSAGE
          };
          return;
        }

        const teamUsers = isHomeUser ? homeTeamUsers : await (match as any).getAwayTeamUsers();
        const teamUserIds = teamUsers.map((u: any) => String(u.id));

        const existingTeamStats = await MatchStatistics.findAll({
          where: {
            match_id: matchId,
            user_id: teamUserIds
          }
        });

        const existingOtherGoalsSum = existingTeamStats.reduce((sum, item: any) => {
          if (String(item.user_id) !== String(userId)) {
            return sum + Math.max(0, Number(item.goals) || 0);
          }
          return sum;
        }, 0);

        if (existingOtherGoalsSum + safeGoals > teamGoalsCap) {
          ctx.status = 400;
          ctx.body = {
            success: false,
            message: MAX_GOALS_EXCEEDED_MESSAGE
          };
          return;
        }

        safeAssists = Math.min(safeAssists, teamGoalsCap);
      }

      const safeCleanSheets = Math.max(0, Number(stat.cleanSheets || stat.cleanSheet) || 0);
      const safePenalties = Math.max(0, Number(stat.penalties) || 0);
      const safeFreeKicks = Math.max(0, Number(stat.freeKicks) || 0);
      const safeDefence = Math.max(0, Number(stat.defence) || 0);

      console.log(`📊 Processing stats for user ${userId}:`, {
        goals: stat.goals,
        assists: stat.assists,
        cleanSheets: stat.cleanSheets || stat.cleanSheet,
        defence: stat.defence,
        impact: stat.impact
      });

      // Check permissions: admins can edit anyone, players can only edit themselves
      if (!isAdmin && userId !== currentUserId) {
        ctx.throw(403, 'You can only submit your own stats');
        return;
      }

      const homeGoalsForImpact = Math.max(0, Number(match.homeTeamGoals || 0));
      const awayGoalsForImpact = Math.max(0, Number(match.awayTeamGoals || 0));
      const totalGoalsForImpact = homeGoalsForImpact + awayGoalsForImpact;
      const captainPicksForImpact = await sequelize.query(
        `SELECT "homeMentalityId", "awayMentalityId" FROM "Matches" WHERE id = $1`,
        { bind: [matchId], type: QueryTypes.SELECT }
      );
      const picksForImpact = (captainPicksForImpact[0] as any) || {};
      const isMentalityPickForImpact =
        (picksForImpact.homeMentalityId && String(picksForImpact.homeMentalityId) === String(userId)) ||
        (picksForImpact.awayMentalityId && String(picksForImpact.awayMentalityId) === String(userId));

      // Client-shared Match Contribution Index formula
      // Baseline is total goals in the match:
      // Goal = 100% baseline, Assist = 50% of baseline, CleanSheet = 15%, DefensiveImpact = 10%, Mentality = 5%
      const goalContribution = totalGoalsForImpact > 0 ? (safeGoals / totalGoalsForImpact) * 100 : 0;
      const assistContribution = totalGoalsForImpact > 0 ? (safeAssists / totalGoalsForImpact) * 50 : 0;
      const cleanSheetContribution = safeCleanSheets > 0 ? 15 * safeCleanSheets : 0;
      const defensiveContribution = safeDefence * 10;
      const mentalityContribution = isMentalityPickForImpact ? 5 : 0;
      const rawContribution =
        goalContribution +
        assistContribution +
        cleanSheetContribution +
        defensiveContribution +
        mentalityContribution;

      const computedImpact = clampPercentage(rawContribution);

      const [statRecord, created] = await MatchStatistics.findOrCreate({
        where: { match_id: matchId, user_id: userId },
        defaults: {
          match_id: matchId,
          user_id: userId,
          goals: safeGoals,
          assists: safeAssists,
          cleanSheets: safeCleanSheets,
          penalties: safePenalties,
          freeKicks: safeFreeKicks,
          yellowCards: stat.yellowCards || 0,
          redCards: stat.redCards || 0,
          defence: safeDefence,
          impact: computedImpact,
          minutesPlayed: stat.minutesPlayed || 0,
          rating: stat.rating || 0,
          xpAwarded: 0
        }
      });

      console.log(`📊 Stats record ${created ? 'CREATED' : 'FOUND'} for user ${userId}`);

      const updateData = {
        goals: safeGoals,
        assists: safeAssists,
        cleanSheets: safeCleanSheets,
        penalties: safePenalties,
        freeKicks: safeFreeKicks,
        defence: safeDefence,
        impact: computedImpact
      };

      console.log(`📊 Updating stats for user ${userId}:`, updateData);

      await statRecord.update(updateData);

      // Mark the player's own submission so stats reminders stop for them.
      // (A match_statistics row alone doesn't mean submitted — XP recalc
      // creates zero rows for everyone when the score is uploaded.)
      if (String(userId) === String(currentUserId)) {
        try {
          await sequelize.query(
            `UPDATE match_statistics SET stats_submitted_at = NOW() WHERE match_id = :matchId AND user_id = :userId`,
            { replacements: { matchId, userId } }
          );
        } catch (submittedErr) {
          console.error('Failed to set stats_submitted_at:', submittedErr);
        }
      }

      // Verify stats were saved correctly
      const verifyStats = await MatchStatistics.findOne({
        where: { match_id: matchId, user_id: userId }
      });
      console.log(`✅ Stats VERIFIED in DB for user ${userId}:`, {
        match_id: verifyStats?.match_id,
        user_id: verifyStats?.user_id,
        goals: verifyStats?.goals,
        assists: verifyStats?.assists,
        cleanSheets: verifyStats?.cleanSheets
      });

      // 🎮 IMMEDIATELY AWARD XP when stats are submitted (or UPDATE if stats changed)
      try {
        const homeTeamUserIds = await sequelize.query<{ userId: string }>(
          `SELECT DISTINCT "userId" FROM "UserHomeMatches" WHERE "matchId" = :matchId`,
          { replacements: { matchId }, type: QueryTypes.SELECT }
        );
        const awayTeamUserIds = await sequelize.query<{ userId: string }>(
          `SELECT DISTINCT "userId" FROM "UserAwayMatches" WHERE "matchId" = :matchId`,
          { replacements: { matchId }, type: QueryTypes.SELECT }
        );

        const isHome = homeTeamUserIds.some(u => String(u.userId) === String(userId));
        const isAway = awayTeamUserIds.some(u => String(u.userId) === String(userId));
        const homeGoals = match.homeTeamGoals ?? 0;
        const awayGoals = match.awayTeamGoals ?? 0;

        let teamResult: 'win' | 'draw' | 'lose' = 'lose';
        if (isHome && homeGoals > awayGoals) teamResult = 'win';
        else if (isAway && awayGoals > homeGoals) teamResult = 'win';
        else if (homeGoals === awayGoals) teamResult = 'draw';

        let newXpToAward = 0;
        const breakdown: string[] = [];

        // Win/Draw/Loss
        if (teamResult === 'win') {
          newXpToAward += xpPointsTable.winningTeam;
          breakdown.push(`Win: +${xpPointsTable.winningTeam}`);
        } else if (teamResult === 'draw') {
          newXpToAward += xpPointsTable.draw;
          breakdown.push(`Draw: +${xpPointsTable.draw}`);
        } else {
          newXpToAward += xpPointsTable.losingTeam;
          breakdown.push(`Loss: +${xpPointsTable.losingTeam}`);
        }

        // Goals
        if (safeGoals > 0) {
          const goalXP = (teamResult === 'win' ? xpPointsTable.goal.win : xpPointsTable.goal.lose) * safeGoals;
          newXpToAward += goalXP;
          breakdown.push(`Goals (${safeGoals}): +${goalXP}`);
        }

        // Assists
        if (safeAssists > 0) {
          const assistXP = (teamResult === 'win' ? xpPointsTable.assist.win : xpPointsTable.assist.lose) * safeAssists;
          newXpToAward += assistXP;
          breakdown.push(`Assists (${safeAssists}): +${assistXP}`);
        }

        // Clean Sheets
        const cleanSheets = safeCleanSheets;
        if (cleanSheets > 0) {
          const cleanSheetXP = xpPointsTable.cleanSheet * cleanSheets;
          newXpToAward += cleanSheetXP;
          breakdown.push(`Clean Sheets (${cleanSheets}): +${cleanSheetXP}`);
        }

        // � MOTM (Man of the Match) XP - Check votes received by this user
        try {
          // Get all votes for this match where this user was voted for (MOTM votes only)
          const votesResult = await sequelize.query(
            `SELECT COUNT(DISTINCT "voterId") as vote_count FROM "Votes" WHERE "matchId" = $1 AND "votedForId" = $2 AND (category IS NULL OR category = 'motm')`,
            { bind: [matchId, userId], type: QueryTypes.SELECT }
          );

          const voteCount = parseInt((votesResult[0] as any)?.vote_count || '0', 10);

          if (voteCount > 0) {
            // Individual vote XP (motmVote) - XP for each vote received
            const voteXP = (teamResult === 'win' ? xpPointsTable.motmVote.win : xpPointsTable.motmVote.lose) * voteCount;
            newXpToAward += voteXP;
            breakdown.push(`MOTM Votes (${voteCount}): +${voteXP}`);
            console.log(`🗳️ User ${userId} received ${voteCount} MOTM votes - +${voteXP} XP`);

            // Check if this user has the MOST votes (is the actual MOTM winner)
            const mostVotesResult = await sequelize.query(
              `SELECT "votedForId", COUNT(DISTINCT "voterId") as vote_count 
               FROM "Votes" 
               WHERE "matchId" = $1 AND (category IS NULL OR category = 'motm')
               GROUP BY "votedForId" 
               ORDER BY vote_count DESC 
               LIMIT 1`,
              { bind: [matchId], type: QueryTypes.SELECT }
            );


            const top = (mostVotesResult[0] as any) || null;
            const topVotedForId = top?.votedForId ? String(top.votedForId) : '';
            if (topVotedForId && topVotedForId === String(userId)) {
              const motmWinnerXP = teamResult === 'win' ? xpPointsTable.motm.win : xpPointsTable.motm.lose;
              if (motmWinnerXP > 0) {
                newXpToAward += motmWinnerXP;
                breakdown.push(`MOTM Winner: +${motmWinnerXP}`);
              }
            }
          }
        } catch (motmErr) {
          console.error('⚠️ Error checking MOTM votes:', motmErr);
        }

        // �🏆 CAPTAIN PICKS XP - Check if this user was selected for captain picks
        try {
          // Get captain picks for this match (both home and away teams)
          // Table name is "Matches" (with capital M) in database
          const captainPicksResult = await sequelize.query(
            `SELECT "homeDefensiveImpactId", "awayDefensiveImpactId", "homeMentalityId", "awayMentalityId" FROM "Matches" WHERE id = $1`,
            { bind: [matchId], type: QueryTypes.SELECT }
          );

          if (captainPicksResult.length > 0) {
            const picks = captainPicksResult[0] as any;
            console.log(`🏆 Captain Picks for match ${matchId}:`, JSON.stringify(picks));

            // Defensive Impact XP - check both home and away picks
            const isDefensivePick =
              (picks.homeDefensiveImpactId && String(picks.homeDefensiveImpactId) === String(userId)) ||
              (picks.awayDefensiveImpactId && String(picks.awayDefensiveImpactId) === String(userId));

            if (isDefensivePick) {
              const defenseXP = teamResult === 'win' ? xpPointsTable.defensiveImpact.win : xpPointsTable.defensiveImpact.lose;
              newXpToAward += defenseXP;
              breakdown.push(`Defensive Impact (Captain Pick): +${defenseXP}`);
              console.log(`🛡️ User ${userId} selected for Defensive Impact - +${defenseXP} XP`);
            }

            // Mentality XP - check both home and away picks
            const isMentalityPick =
              (picks.homeMentalityId && String(picks.homeMentalityId) === String(userId)) ||
              (picks.awayMentalityId && String(picks.awayMentalityId) === String(userId));

            if (isMentalityPick) {
              const mentalityXP = teamResult === 'win' ? xpPointsTable.mentality.win : xpPointsTable.mentality.lose;
              newXpToAward += mentalityXP;
              breakdown.push(`Mentality (Captain Pick): +${mentalityXP}`);
              console.log(`💪 User ${userId} selected for Mentality - +${mentalityXP} XP`);
            }
          }
        } catch (captainErr) {
          console.error('⚠️ Error checking captain picks:', captainErr);
        }

        console.log(`🎮 XP CALCULATION for user ${userId}:`);
        console.log(`   Team Result: ${teamResult.toUpperCase()}`);
        console.log(`   Breakdown: ${breakdown.join(', ')}`);
        console.log(`   New XP to award: +${newXpToAward}`);

        // 💰 CHECK IF XP WAS ALREADY AWARDED (for stat updates)
        // Table name is "match_statistics" (snake_case) in database
        console.log(`🔍 Checking existing XP for matchId=${matchId}, userId=${userId}`);

        const existingXPResult = await sequelize.query(
          `SELECT xp_awarded FROM match_statistics WHERE match_id = $1 AND user_id = $2`,
          { bind: [matchId, userId], type: QueryTypes.SELECT }
        );

        console.log(`🔍 Existing XP Query Result:`, JSON.stringify(existingXPResult));

        const previouslyAwardedXP = (existingXPResult[0] as any)?.xp_awarded || 0;
        const xpDifference = newXpToAward - previouslyAwardedXP;

        console.log(`📊 XP UPDATE CHECK:`);
        console.log(`   Previously awarded XP: ${previouslyAwardedXP}`);
        console.log(`   New XP to award: ${newXpToAward}`);
        console.log(`   Difference (to add/subtract): ${xpDifference > 0 ? '+' : ''}${xpDifference}`);

        // Get current user XP
        const userResult = await sequelize.query(
          `SELECT id, "firstName", xp FROM users WHERE id = $1`,
          { bind: [userId], type: QueryTypes.SELECT }
        );

        console.log(`🔍 User Query Result:`, JSON.stringify(userResult));

        if (userResult.length > 0) {
          const user = userResult[0] as any;
          const currentXP = user.xp || 0;
          const finalXP = Math.max(0, currentXP + xpDifference); // Ensure XP doesn't go negative

          console.log(`📝 Updating user XP: ${currentXP} + (${xpDifference}) = ${finalXP}`);

          // Update user XP using raw SQL (add or subtract the difference)
          const updateUserResult = await sequelize.query(
            `UPDATE users SET xp = $1 WHERE id = $2 RETURNING xp`,
            { bind: [finalXP, userId], type: QueryTypes.UPDATE }
          );
          console.log(`📝 User XP Update Result:`, JSON.stringify(updateUserResult));

          // Update match_statistics with new xp_awarded value
          const updateStatsResult = await sequelize.query(
            `UPDATE match_statistics SET xp_awarded = $1 WHERE match_id = $2 AND user_id = $3 RETURNING xp_awarded`,
            { bind: [newXpToAward, matchId, userId], type: QueryTypes.UPDATE }
          );
          console.log(`📝 match_statistics Update Result:`, JSON.stringify(updateStatsResult));

          if (xpDifference > 0) {
            console.log(`💰 XP ADDED! User ${userId} (${user.firstName}): +${xpDifference} XP`);
          } else if (xpDifference < 0) {
            console.log(`📉 XP REDUCED! User ${userId} (${user.firstName}): ${xpDifference} XP`);
          } else {
            console.log(`⚖️ XP UNCHANGED! User ${userId} (${user.firstName}): No change`);
          }
          console.log(`   Total XP: ${currentXP} → ${finalXP}`);

          // Verify both tables
          const verifyUser = await sequelize.query(
            `SELECT xp FROM users WHERE id = $1`,
            { bind: [userId], type: QueryTypes.SELECT }
          );
          const verifyStats = await sequelize.query(
            `SELECT xp_awarded FROM match_statistics WHERE match_id = $1 AND user_id = $2`,
            { bind: [matchId, userId], type: QueryTypes.SELECT }
          );
          console.log(`   ✅ VERIFIED - users.xp: ${(verifyUser[0] as any)?.xp}`);
          console.log(`   ✅ VERIFIED - match_statistics.xp_awarded: ${(verifyStats[0] as any)?.xp_awarded}`);
        } else {
          console.log(`❌ User not found with id: ${userId}`);
        }
      } catch (xpErr: any) {
        console.error('⚠️ Could not award XP - FULL ERROR:', xpErr);
        console.error('⚠️ Error message:', xpErr?.message);
        console.error('⚠️ Error stack:', xpErr?.stack);
      }

      console.log(`🏁 XP Processing complete for user ${userId}`);

      // Update cache
      try {
        cache.updateLeaderboard(`leaderboard_goals_${match.leagueId}_all`, { playerId: userId, value: safeGoals });
        cache.updateLeaderboard(`leaderboard_assists_${match.leagueId}_all`, { playerId: userId, value: safeAssists });
        if (safeCleanSheets > 0) {
          cache.updateLeaderboard(`leaderboard_cleanSheet_${match.leagueId}_all`, { playerId: userId, value: 1 });
        }
        cache.del(`user_achievements_${userId}`);
        cache.del(`user_global_stats_${userId}`);
        cache.clearPattern(`player_trophies_${userId}`);
      } catch { }
    }

    try {
      await recalculateMatchXPForCurrentState(matchId);
    } catch (recalcErr) {
      console.error('Could not recalculate match XP after stats submission:', recalcErr);
    }

    if (match.leagueId) {
      try {
        await Promise.all([
          calculateAndSaveLeaguePlayerRanks(match.leagueId, match.seasonId || null, matchId),
          ...(match.seasonId ? [calculateAndSaveLeaguePlayerRanks(match.leagueId, null, matchId)] : []),
        ]);
      } catch (rankErr) {
        console.error('Failed to update league player ranks after stats submission:', rankErr);
      }
    }

    console.log(`✅ Stats submission complete - sending response`);

    // After stats submitted, re-check if league is now complete
    // (completion requires last 2 matches to have all players' stats)
    try {
      const completionResult = await checkAndCompleteLeagueAfterMatch(matchId);
      if (completionResult.leagueCompleted) {
        console.log(`🏆 League completed after stats submission for match ${matchId}!`);
      }
    } catch (completionErr) {
      console.error('Failed to check league completion after stats:', completionErr);
    }

    // Invalidate match caches
    try {
      cache.del(`match_${matchId}`);
      if (match.leagueId) {
        cache.clearPattern(`league_${match.leagueId}`);
        cache.clearPattern(`matches_league_${match.leagueId}`);
      }
      cache.clearPattern('leaderboard_');
      cache.clearPattern('trophy_room_');
      cache.clearPattern('achievements:');
      cache.clearPattern('career_dashboard_');
      cache.clearPattern('player_profile_');
      invalidateMemoryCache('/leaderboard');
      invalidateMemoryCache('/users/me/achievements');
      invalidateMemoryCache('/users/me/global-stats');
      invalidateMemoryCache('/leagues/trophy-room');
    } catch (cacheErr) {
      console.error('Failed to invalidate match cache after stats submission:', cacheErr);
    }

    ctx.body = { success: true, message: 'Stats submitted successfully' };
  } catch (err) {
    console.error('Submit stats error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to submit stats' };
  }
};

// Get match votes
export const getMatchVotes = async (ctx: Context) => {
  const { id: matchId } = ctx.params;

  if (!ctx.state.user) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  const userId = ctx.state.user.userId || ctx.state.user.id;
  const cacheKey = `match_votes_${matchId}_${userId}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    ctx.body = cached;
    return;
  }

  try {
    // Get all MOTM votes grouped by votedForId
    const votes = await Vote.findAll({
      where: { matchId, category: { [Op.or]: ['motm', null] } },
      attributes: ['votedForId', [fn('COUNT', fn('DISTINCT', col('voterId'))), 'count']],
      group: ['votedForId']
    });

    // Convert to object format { playerId: count }
    const votesObject: Record<string, number> = {};
    votes.forEach((v: any) => {
      votesObject[v.votedForId] = Number(v.get('count'));
    });

    // Add guest display aliases: guest-<guestId> -> same count as guest mirror user id.
    const { mirrorToDisplay } = await getMatchGuestMirrorMaps(matchId);
    mirrorToDisplay.forEach((displayId, mirrorUserId) => {
      if (typeof votesObject[mirrorUserId] === 'number') {
        votesObject[displayId] = votesObject[mirrorUserId];
      }
    });

    // Get current user's MOTM vote
    const userVote = await Vote.findOne({
      where: { matchId, voterId: userId, category: { [Op.or]: ['motm', null] } },
      attributes: ['votedForId']
    });


    const rawUserVote = userVote?.votedForId ? String(userVote.votedForId) : null;
    const userVoteDisplay = rawUserVote ? (mirrorToDisplay.get(rawUserVote) || rawUserVote) : null;

    const result = {
      success: true,
      votes: votesObject,
      userVote: userVoteDisplay
    };

    cache.set(cacheKey, result, 60); // Cache for 1 minute
    ctx.body = result;
  } catch (err) {
    console.error('Get votes error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to fetch votes' };
  }
};

// Get match by ID
export const getMatchById = async (ctx: Context) => {
  const { matchId } = ctx.params;
  const cacheKey = `match_${matchId}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    ctx.set('X-Cache', 'HIT');
    ctx.body = cached;
    return;
  }

  try {
    console.log('🔍 Fetching match with ID:', matchId);

    const match = await Match.findByPk(matchId, {
      include: [
        { model: League, as: 'league', attributes: ['id', 'name', 'deleted'] },
        { model: User, as: 'homeTeamUsers', attributes: ['id', 'firstName', 'lastName', 'profilePicture', 'shirtNumber', 'position'] },
        { model: User, as: 'awayTeamUsers', attributes: ['id', 'firstName', 'lastName', 'profilePicture', 'shirtNumber', 'position'] },
        { model: MatchGuest, as: 'guestPlayers', attributes: ['id', 'firstName', 'lastName', 'shirtNumber', 'team'] }
      ]
    });

    console.log('🔍 Match query result:', match ? 'Found' : 'Not found');

    if (!match || (match as any).deleted || ((match as any).league && (match as any).league.deleted)) {
      console.log('❌ Match not found in database');
      ctx.status = 404;
      ctx.body = { success: false, message: 'Match not found' };
      return;
    }

    let seasonMatchNumber: number | null = null;
    try {
      if (match.leagueId && match.seasonId) {
        const seasonMatches = await Match.findAll({
          where: {
            leagueId: match.leagueId,
            seasonId: match.seasonId
          },
          attributes: ['id', 'date', 'createdAt', 'deleted', 'archived', 'status', 'resultPublishedAt', 'resultUploadedAt', 'homeTeamGoals', 'awayTeamGoals'],
          order: [['date', 'ASC'], ['createdAt', 'ASC']],
          raw: true
        });

        let seq = 0;
        for (const m of seasonMatches) {
          const isDeletedOrArchived = Boolean((m as any).deleted || (m as any).archived);
          const isResult = ['RESULT_PUBLISHED', 'RESULT_UPLOADED', 'COMPLETED', 'FINISHED', 'IN_PROGRESS', 'REVISION_REQUESTED'].includes(String((m as any).status || '').toUpperCase())
            || Boolean((m as any).resultPublishedAt || (m as any).resultUploadedAt);

          if (!isDeletedOrArchived || isResult) {
            seq++;
            if (String(m.id) === String(match.id)) {
              seasonMatchNumber = seq;
              break;
            }
          }
        }
      }
    } catch (seasonErr) {
      console.warn('Could not compute season match number:', seasonErr);
    }

    let homeWinPct = match.homeWinPct;
    let awayWinPct = match.awayWinPct;

    if (homeWinPct === null || homeWinPct === undefined || awayWinPct === null || awayWinPct === undefined) {
      try {
        const removed = (match as any).removed || { home: [], away: [] };
        const removedHome = new Set((removed.home || []).map(String));
        const removedAway = new Set((removed.away || []).map(String));

        const homePlayerIds = ((match as any).homeTeamUsers || []).map((p: any) => String(p.id));
        const awayPlayerIds = ((match as any).awayTeamUsers || []).map((p: any) => String(p.id));

        const prediction = await calculateMatchupPrediction(
          match.leagueId || null,
          match.seasonId || null,
          homePlayerIds,
          awayPlayerIds,
          match.id,
          removed
        );
        homeWinPct = prediction.matchupPct;
        awayWinPct = 100 - prediction.matchupPct;

        await match.update({ homeWinPct, awayWinPct });
      } catch (calcErr) {
        console.warn('Could not compute fallback win pct on the fly in getMatchById:', calcErr);
      }
    }

    let availableUsers: any[] = [];
    let unavailableUsers: any[] = [];
    try {
      const availRecords = await MatchAvailability.findAll({
        where: { match_id: matchId, status: ['available', 'unavailable'] }
      });
      const respondedUserIds = Array.from(new Set<string>(availRecords.map((a: any) => String(a.user_id))));
      if (respondedUserIds.length > 0) {
        const usersData = await User.findAll({
          where: { id: { [Op.in]: respondedUserIds } },
          attributes: ['id', 'firstName', 'lastName', 'profilePicture', 'shirtNumber']
        });
        const userMap = new Map(usersData.map((u: any) => [u.id, u.toJSON()]));
        availRecords.forEach((a: any) => {
          const uData = userMap.get(a.user_id);
          if (uData) {
            if (a.status === 'available') availableUsers.push(uData);
            else if (a.status === 'unavailable') unavailableUsers.push(uData);
          }
        });
      }
    } catch (availErr) {
      console.warn('Could not fetch match availability in getMatchById:', availErr);
    }

    const payload = {
      success: true,
      match: {
        id: match.id,
        leagueId: match.leagueId,
        seasonId: match.seasonId,
        seasonMatchNumber,
        date: match.date,
        start: (match as any).start,
        end: (match as any).end,
        location: (match as any).location,
        homeTeamName: (match as any).homeTeamName,
        awayTeamName: (match as any).awayTeamName,
        homeTeamImage: (match as any).homeTeamImage,
        awayTeamImage: (match as any).awayTeamImage,
        homeTeamGoals: match.homeTeamGoals,
        awayTeamGoals: match.awayTeamGoals,
        homeCaptainId: match.homeCaptainId,
        awayCaptainId: match.awayCaptainId,
        homeCaptainConfirmed: (match as any).homeCaptainConfirmed ?? false,
        awayCaptainConfirmed: (match as any).awayCaptainConfirmed ?? false,
        homeWinPct,
        awayWinPct,
        notes: (match as any).notes || null,
        notificationMessage: (match as any).notes || null,
        status: match.status,
        league: (match as any).league,
        homeTeamUsers: (match as any).homeTeamUsers,
        awayTeamUsers: (match as any).awayTeamUsers,
        availableUsers,
        unavailableUsers,
        guests: (match as any).guestPlayers || []
      }
    };
    cache.set(cacheKey, payload, 10);
    ctx.set('X-Cache', 'MISS');
    ctx.body = payload;
  } catch (err) {
    console.error('❌ Get match error:', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to fetch match', error: err instanceof Error ? err.message : String(err) };
  }
};

// Get all matches
export const getAllMatches = async (ctx: Context) => {
  const authUserId = String(ctx.state.user?.userId || ctx.state.user?.id || '');
  if (!authUserId) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  try {
    const userId = authUserId;
    const requestedLimit = Number(ctx.query.limit);
    const requestedPage = Number(ctx.query.page);
    const leagueId = typeof ctx.query.leagueId === 'string' ? ctx.query.leagueId.trim() : '';
    const seasonId = typeof ctx.query.seasonId === 'string' ? ctx.query.seasonId.trim() : '';
    const all = String(ctx.query.all || '') === '1';

    const MAX_LIMIT = 500;
    const DEFAULT_LIMIT = 200;
    const limit = all
      ? MAX_LIMIT
      : (Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(Math.floor(requestedLimit), MAX_LIMIT)
        : DEFAULT_LIMIT);
    const page = Number.isFinite(requestedPage) && requestedPage > 0 ? Math.floor(requestedPage) : 1;
    const offset = (page - 1) * limit;

    // Restrict matches to leagues the current user can access.
    const me = await User.findByPk(userId, {
      attributes: ['id'],
      include: [
        { model: League, as: 'leagues', attributes: ['id', 'deleted'], where: { deleted: false }, required: false, through: { attributes: [] } },
        { model: League, as: 'administeredLeagues', attributes: ['id', 'deleted'], where: { deleted: false }, required: false, through: { attributes: [] } }
      ]
    });

    if (!me) {
      ctx.throw(401, 'Unauthorized');
      return;
    }

    const accessibleLeagueIds = new Set<string>([
      ...(((me as any).leagues || []) as Array<{ id: string | number }>).map((l) => String(l.id)),
      ...(((me as any).administeredLeagues || []) as Array<{ id: string | number }>).map((l) => String(l.id)),
    ]);

    if (accessibleLeagueIds.size === 0) {
      ctx.body = {
        success: true,
        page,
        limit,
        total: 0,
        totalPages: 0,
        matches: []
      };
      return;
    }

    if (leagueId && !accessibleLeagueIds.has(String(leagueId))) {
      ctx.status = 403;
      ctx.body = { success: false, message: 'Access denied for this league' };
      return;
    }

    const where: any = {};
    if (leagueId) where.leagueId = leagueId;
    else where.leagueId = { [Op.in]: Array.from(accessibleLeagueIds) };
    if (seasonId) where.seasonId = seasonId;
    where.deleted = false;

    const total = await Match.count({ where });
    const matches = await Match.findAll({
      where,
      include: [
        { model: League, as: 'league', attributes: ['id', 'name', 'deleted'], where: { deleted: false }, required: true }
      ],
      order: [['date', 'DESC']],
      limit,
      offset
    });

    ctx.body = {
      success: true,
      page,
      limit,
      total,
      totalPages: total > 0 ? Math.ceil(total / limit) : 0,
      matches: matches.map(m => ({
        id: m.id,
        leagueId: m.leagueId,
        seasonId: m.seasonId,
        date: m.date,
        start: (m as any).start,
        end: (m as any).end,
        location: (m as any).location,
        status: m.status,
        homeTeamName: (m as any).homeTeamName,
        awayTeamName: (m as any).awayTeamName,
        homeTeamGoals: m.homeTeamGoals,
        awayTeamGoals: m.awayTeamGoals,
        archived: Boolean((m as any).archived),
        updatedAt: (m as any).updatedAt,
        createdAt: (m as any).createdAt,
        league: (m as any).league
      }))
    };
  } catch (err) {
    console.error('Get all matches error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to fetch matches' };
  }
};

// Get match stats
export const getMatchStats = async (ctx: Context) => {
  const { matchId } = ctx.params;
  const { playerId } = ctx.query as { playerId?: string };

  if (!ctx.state.user) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  try {
    // If playerId is provided, get stats for that specific player only
    if (playerId) {
      let targetUserId = String(playerId);
      // Support guest IDs from UI (guest-<guestId> or raw guestId)
      try {
        targetUserId = await resolveTargetUserIdForMatch(targetUserId, matchId);
      } catch {
        // keep original if resolution fails; query below may still find a direct user stat
        targetUserId = String(playerId);
      }

      const teamForTarget = await getPlayerTeamForMatch(targetUserId, matchId);
      if (!teamForTarget) {
        ctx.body = { success: true, stats: null };
        return;
      }

      const stat = await MatchStatistics.findOne({
        where: { match_id: matchId, user_id: targetUserId },
        include: [{ model: User, as: 'user', attributes: ['id', 'firstName', 'lastName', 'profilePicture', 'provider', 'providerId'] }]
      });

      if (stat) {
        const statUser = (stat as any).user as any;
        const isGuestMirror =
          String(statUser?.provider || '') === 'guest' &&
          String(statUser?.providerId || '').trim() !== '';
        const displayUserId = isGuestMirror
          ? `guest-${String(statUser.providerId)}`
          : String(stat.user_id);

        ctx.body = {
          success: true,
          stats: {
            userId: stat.user_id,
            displayUserId,
            goals: stat.goals,
            assists: stat.assists,
            cleanSheets: stat.cleanSheets,
            penalties: stat.penalties,
            freeKicks: stat.freeKicks,
            defence: stat.defence,
            impact: stat.impact,
            impactPercent: `${Number(stat.impact) || 0}%`,
            xpAwarded: (stat as any).xpAwarded || 0,
            user: statUser
              ? {
                id: statUser.id,
                firstName: statUser.firstName,
                lastName: statUser.lastName,
                profilePicture: statUser.profilePicture
              }
              : null
          }
        };
      } else {
        ctx.body = {
          success: true,
          stats: null
        };
      }
      return;
    }

    // Otherwise, get all stats for the match
    const [stats, motmVotes] = await Promise.all([
      MatchStatistics.findAll({
        where: { match_id: matchId },
        include: [{ model: User, as: 'user', attributes: ['id', 'firstName', 'lastName', 'profilePicture', 'provider', 'providerId'] }]
      }),
      Vote.findAll({
        where: { matchId, category: { [Op.or]: ['motm', null] } },
        attributes: ['voterId'],
        raw: true
      })
    ]);

    const voterIds = Array.from(
      new Set(
        (motmVotes as Array<{ voterId?: string | number }>)
          .map((v) => String(v?.voterId || '').trim())
          .filter(Boolean)
      )
    );
    const voterIdSet = new Set(voterIds);

    ctx.body = {
      success: true,
      voterIds,
      stats: stats.map(s => {
        const statUser = (s as any).user as any;
        const isGuestMirror =
          String(statUser?.provider || '') === 'guest' &&
          String(statUser?.providerId || '').trim() !== '';
        const displayUserId = isGuestMirror
          ? `guest-${String(statUser.providerId)}`
          : String(s.user_id);

        const hasSubmitted = (
          Number(s.goals || 0) > 0 ||
          Number(s.assists || 0) > 0 ||
          Number(s.cleanSheets || 0) > 0 ||
          Number(s.defence || 0) > 0 ||
          Number(s.penalties || 0) > 0 ||
          Number(s.freeKicks || 0) > 0 ||
          Number(s.yellowCards || 0) > 0 ||
          Number(s.redCards || 0) > 0 ||
          (Number(s.impact || 0) > 0 && Number(s.minutesPlayed || 0) === 0 && Number(s.rating || 0) === 0) ||
          voterIdSet.has(String(s.user_id))
        );

        return {
          userId: s.user_id,
          displayUserId,
          goals: s.goals,
          assists: s.assists,
          cleanSheets: s.cleanSheets,
          penalties: s.penalties,
          freeKicks: s.freeKicks,
          defence: s.defence,
          impact: s.impact,
          impactPercent: `${Number(s.impact) || 0}%`,
          xpAwarded: (s as any).xpAwarded || 0,
          hasSubmittedStats: hasSubmitted,
          user: statUser
            ? {
              id: statUser.id,
              firstName: statUser.firstName,
              lastName: statUser.lastName,
              profilePicture: statUser.profilePicture
            }
            : null
        };
      })
    };
  } catch (err) {
    console.error('Get match stats error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to fetch stats' };
  }
};

// Get match availability
export const getMatchAvailability = async (ctx: Context) => {
  const { matchId } = ctx.params;

  if (!ctx.state.user) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  try {
    const availability = await MatchAvailability.findAll({
      where: { match_id: matchId },
      include: [{ model: User, as: 'userRecord', attributes: ['id', 'firstName', 'lastName', 'profilePicture'] }]
    });

    const availableOrderedUserIds = availability
      .filter(a => a.status === 'available')
      .sort((a, b) => {
        const aTime = new Date(((a as any).created_at ?? (a as any).createdAt ?? 0)).getTime();
        const bTime = new Date(((b as any).created_at ?? (b as any).createdAt ?? 0)).getTime();
        return aTime - bTime;
      })
      .map(a => String(a.user_id));

    const availableOrderMap: Record<string, number> = {};
    availableOrderedUserIds.forEach((uid, idx) => {
      availableOrderMap[uid] = idx + 1;
    });

    ctx.body = {
      success: true,
      availability: availability.map(a => ({
        userId: a.user_id,
        available: a.status === 'available',
        acceptedAt: (a as any).created_at ?? (a as any).createdAt ?? null,
        user: (a as any).userRecord
      })),
      // Also return just the available user IDs for simpler client consumption
      availableUserIds: availability
        .filter(a => a.status === 'available')
        .map(a => a.user_id),
      // Ordered by acceptance timestamp (first accepted = 1)
      availableOrderedUserIds,
      availableOrderMap
    };
  } catch (err) {
    console.error('Get availability error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to fetch availability' };
  }
};

// Update match
export const updateMatch = async (ctx: Context) => {
  const { id } = ctx.params;
  const { date, status, homeTeamGoals, awayTeamGoals, archived } = ctx.request.body as any;

  if (!ctx.state.user) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  try {
    const match = await Match.findByPk(id, {
      include: [{ model: League, as: 'league', include: [{ model: User, as: 'administeredLeagues', attributes: ['id'] }] }]
    });

    if (!match) {
      ctx.throw(404, 'Match not found');
      return;
    }

    if (Boolean((match as any).deleted)) {
      ctx.status = 410;
      ctx.body = {
        success: false,
        message: 'This match is permanently deleted and cannot be restored or updated'
      };
      return;
    }

    const isAdmin = (match as any).league?.administeredLeagues?.some((a: any) => String(a.id) === String(ctx.state.user.userId));
    if (!isAdmin) {
      ctx.throw(403, 'Only league admins can update matches');
      return;
    }

    const updateData: any = {};
    if (date) updateData.date = new Date(date);
    if (status) updateData.status = status;
    if (typeof homeTeamGoals === 'number') updateData.homeTeamGoals = homeTeamGoals;
    if (typeof awayTeamGoals === 'number') updateData.awayTeamGoals = awayTeamGoals;
    if (typeof archived === 'boolean') updateData.archived = archived;

    const includesScoreUpdate = typeof homeTeamGoals === 'number' || typeof awayTeamGoals === 'number';
    if (includesScoreUpdate) {
      const { registeredPlayers, totalPlayers } = await getMatchPlayerCounts(id);
      const validationMessage = getScoreUploadValidationMessage(registeredPlayers, totalPlayers);
      if (validationMessage) {
        ctx.status = 400;
        ctx.body = { success: false, message: validationMessage };
        return;
      }

      const scoreStatsValidationMsg = await validateScoreVsPlayerStats(id, homeTeamGoals, awayTeamGoals);
      if (scoreStatsValidationMsg) {
        ctx.status = 400;
        ctx.body = { success: false, message: scoreStatsValidationMsg };
        return;
      }
    }

    await match.update(updateData);

    const isCompletedMatch =
      includesScoreUpdate ||
      FINALIZED_MATCH_STATUSES.has(String(match.status || '')) ||
      (match.homeTeamGoals !== null && match.homeTeamGoals !== undefined &&
       match.awayTeamGoals !== null && match.awayTeamGoals !== undefined &&
       String(match.status || '').toUpperCase() !== 'SCHEDULED');

    if (isCompletedMatch) {
      try {
        await recalculateMatchXPForCurrentState(id);
      } catch (recalcErr) {
        console.error('Could not recalculate match XP after match edit:', recalcErr);
      }

      if (match.leagueId) {
        try {
          await Promise.all([
            calculateAndSaveLeaguePlayerRanks(match.leagueId, match.seasonId || null, id),
            ...(match.seasonId ? [calculateAndSaveLeaguePlayerRanks(match.leagueId, null, id)] : []),
          ]);
        } catch (rankErr) {
          console.error('Failed to update league player ranks after match edit:', rankErr);
        }
      }
    }

    // Invalidate match caches
    try {
      cache.del(`match_${id}`);
      if (match.leagueId) {
        cache.clearPattern(`league_${match.leagueId}`);
        cache.clearPattern(`matches_league_${match.leagueId}`);
      }
    } catch (cacheErr) {
      console.error('Failed to invalidate match cache after update:', cacheErr);
    }

    ctx.body = {
      success: true,
      match: {
        id: match.id,
        date: match.date,
        status: match.status,
        homeTeamGoals: match.homeTeamGoals,
        awayTeamGoals: match.awayTeamGoals,
        archived: match.archived
      }
    };
  } catch (err) {
    console.error('Update match error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to update match' };
  }
};

// Delete match
export const deleteMatch = async (ctx: Context) => {
  const { id } = ctx.params;

  if (!ctx.state.user) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  try {
    const match = await Match.findByPk(id, {
      include: [{ model: League, as: 'league', include: [{ model: User, as: 'administeredLeagues', attributes: ['id'] }] }]
    });

    if (!match) {
      ctx.throw(404, 'Match not found');
      return;
    }

    const isAdmin = (match as any).league?.administeredLeagues?.some((a: any) => String(a.id) === String(ctx.state.user.userId));
    if (!isAdmin) {
      ctx.throw(403, 'Only league admins can delete matches');
      return;
    }

    await match.update({
      deleted: true as any,
      archived: true as any
    });

    // Invalidate match caches
    try {
      cache.del(`match_${id}`);
      if (match.leagueId) {
        cache.clearPattern(`league_${match.leagueId}`);
        cache.clearPattern(`matches_league_${match.leagueId}`);
        cache.clearPattern(`user_leagues_`);
        invalidateMemoryCache('/leagues');
        invalidateLeagueCompletionCache(String(match.leagueId));
      }
    } catch (cacheErr) {
      console.error('Failed to invalidate match cache after delete:', cacheErr);
    }

    ctx.body = {
      success: true,
      message: 'Match permanently deleted (stats/history preserved)'
    };
  } catch (err) {
    console.error('Delete match error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to delete match' };
  }
};

// Check if match has stats
export const hasMatchStats = async (ctx: Context) => {
  const { id } = ctx.params;

  if (!ctx.state.user) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  try {
    const count = await MatchStatistics.count({ where: { match_id: id } });

    ctx.body = {
      success: true,
      hasStats: count > 0,
      count
    };
  } catch (err) {
    console.error('Check stats error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to check stats' };
  }
};

// Get captain picks
export const getCaptainPicks = async (ctx: Context) => {
  const { matchId } = ctx.params;

  if (!ctx.state.user) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  const userId = ctx.state.user.userId || ctx.state.user.id;
  const cacheKey = `captain_picks_${matchId}_${userId || 'anon'}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    ctx.body = cached;
    return;
  }

  try {
    const match = await Match.findByPk(matchId);
    if (!match || Boolean((match as any).deleted)) {
      ctx.status = 404;
      ctx.body = { success: false, message: 'Match not found' };
      return;
    }

    const { mirrorToDisplay } = await getMatchGuestMirrorMaps(matchId);
    const toDisplay = (id?: string | null) => {
      if (!id) return null;
      const sid = String(id);
      return mirrorToDisplay.get(sid) || sid;
    };

    let userDefPick: string | null = null;
    let userInfPick: string | null = null;

    if (userId) {
      const userVotes = await Vote.findAll({
        where: { matchId, voterId: userId, category: { [Op.in]: ['defence', 'influence', 'mentality'] } }
      });
      userVotes.forEach((v: any) => {
        if (v.category === 'defence') userDefPick = toDisplay(v.votedForId);
        if (v.category === 'influence' || v.category === 'mentality') userInfPick = toDisplay(v.votedForId);
      });
    }

    // Count votes per player for defence and influence/mentality
    const categoryVoteCounts = await Vote.findAll({
      where: { matchId, category: { [Op.in]: ['defence', 'influence', 'mentality'] } },
      attributes: ['category', 'votedForId', [fn('COUNT', fn('DISTINCT', col('voterId'))), 'count']],
      group: ['category', 'votedForId']
    });

    const defenceVotes: Record<string, number> = {};
    const influenceVotes: Record<string, number> = {};

    categoryVoteCounts.forEach((v: any) => {
      const cat = String(v.category);
      const rawId = String(v.votedForId || '');
      const displayId = toDisplay(rawId) || rawId;
      const count = Number(v.get('count')) || 0;
      if (cat === 'defence') {
        defenceVotes[displayId] = (defenceVotes[displayId] || 0) + count;
      } else {
        influenceVotes[displayId] = (influenceVotes[displayId] || 0) + count;
      }
    });

    // Fallback to team-level picks from Match table ONLY if no votes exist in Votes table for that category
    if (Object.keys(defenceVotes).length === 0) {
      [match.homeDefensiveImpactId, match.awayDefensiveImpactId].filter(Boolean).forEach(id => {
        const sid = toDisplay(id) || String(id);
        defenceVotes[sid] = (defenceVotes[sid] || 0) + 1;
      });
    }

    if (Object.keys(influenceVotes).length === 0) {
      [match.homeMentalityId, match.awayMentalityId].filter(Boolean).forEach(id => {
        const sid = toDisplay(id) || String(id);
        influenceVotes[sid] = (influenceVotes[sid] || 0) + 1;
      });
    }


    const result = {
      success: true,
      userPicks: {
        defence: userDefPick,
        influence: userInfPick
      },
      home: {
        defence: toDisplay(match.homeDefensiveImpactId),
        influence: toDisplay(match.homeMentalityId)
      },
      away: {
        defence: toDisplay(match.awayDefensiveImpactId),
        influence: toDisplay(match.awayMentalityId)
      },
      defenceVotes,
      influenceVotes
    };


    cache.set(cacheKey, result, 300);
    ctx.body = result;
  } catch (err) {
    console.error('Get captain picks error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to fetch captain picks' };
  }
};

// Submit captain picks (Defensive Impact and Mentality)
export const submitCaptainPicks = async (ctx: Context) => {
  const { matchId } = ctx.params;
  const { category, playerId } = ctx.request.body as { category: 'defence' | 'influence'; playerId: string };

  if (!ctx.state.user) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  const userId = ctx.state.user.userId || ctx.state.user.id;

  try {
    const match = await Match.findByPk(matchId, {
      include: [{ model: League, as: 'league', include: [{ model: User, as: 'administeredLeagues', attributes: ['id'] }] }]
    });
    if (!match) {
      ctx.status = 404;
      ctx.body = { success: false, message: 'Match not found' };
      return;
    }

    const isAdmin = (match as any).league?.administeredLeagues?.some((a: any) => String(a.id) === String(userId));
    const requesterTeam = await getPlayerTeamForMatch(String(userId), String(matchId));
    if (!isAdmin && !requesterTeam) {
      ctx.status = 403;
      ctx.body = { success: false, message: 'Only match participants or league admins can save picks' };
      return;
    }

    if (category !== 'defence' && category !== 'influence') {
      ctx.status = 400;
      ctx.body = { success: false, message: 'Invalid captain pick category' };
      return;
    }

    let targetUserId: string | null = null;
    const isNone = !playerId || playerId === 'none' || playerId === 'clear';
    if (!isNone) {
      try {
        targetUserId = await resolveTargetUserIdForMatch(String(playerId), matchId);
      } catch {
        ctx.status = 400;
        ctx.body = { success: false, message: 'Selected player is invalid for this match' };
        return;
      }

      if (String(targetUserId) === String(userId)) {
        ctx.status = 400;
        ctx.body = { success: false, message: 'You cannot select yourself as a captain bonus pick' };
        return;
      }
    }

    const targetTeam = targetUserId ? await getPlayerTeamForMatch(targetUserId, matchId) : null;
    if (!isNone && !targetTeam) {
      ctx.status = 400;
      ctx.body = { success: false, message: 'Selected player is not part of this match' };
      return;
    }

    // Save per-voter Vote record and track previous voted ID for XP deduction
    let previousVotedId: string | null = null;
    if (userId && category) {
      const matchCategories = category === 'influence' ? ['influence', 'mentality'] : ['defence', 'defensive'];
      const existingVote = await Vote.findOne({
        where: { matchId, voterId: userId, category: { [Op.in]: matchCategories } }
      });
      if (existingVote && existingVote.votedForId) {
        previousVotedId = String(existingVote.votedForId);
      }
      if (targetUserId) {
        if (existingVote) {
          await existingVote.update({ votedForId: targetUserId, category });
        } else {
          await Vote.create({ matchId, voterId: userId, votedForId: targetUserId, category });
        }
      } else if (existingVote) {
        await existingVote.destroy();
      }
    }


    const previousPickId = (() => {
      if (!targetTeam) return '';
      if (category === 'defence') {
        return targetTeam === 'home' ? String((match as any).homeDefensiveImpactId || '') : String((match as any).awayDefensiveImpactId || '');
      }
      return targetTeam === 'home' ? String((match as any).homeMentalityId || '') : String((match as any).awayMentalityId || '');
    })();

    // Save pick into selected player's team slot & clear previous pick columns
    if (isNone) {
      if (category === 'defence') {
        await match.update({ homeDefensiveImpactId: null, awayDefensiveImpactId: null });
      } else {
        await match.update({ homeMentalityId: null, awayMentalityId: null });
      }
    } else if (targetTeam === 'home') {
      if (category === 'defence') {
        await match.update({ homeDefensiveImpactId: targetUserId, awayDefensiveImpactId: null });
      } else {
        await match.update({ homeMentalityId: targetUserId, awayMentalityId: null });
      }
    } else if (targetTeam === 'away') {
      if (category === 'defence') {
        await match.update({ awayDefensiveImpactId: targetUserId, homeDefensiveImpactId: null });
      } else {
        await match.update({ awayMentalityId: targetUserId, homeMentalityId: null });
      }
    }


    try {
      await recalculateMatchXPForCurrentState(matchId, [targetUserId, previousVotedId, previousPickId].filter(Boolean) as string[]);
    } catch (recalcErr) {
      console.error('Could not recalculate match XP after captain pick:', recalcErr);
    }


    // Invalidate caches across system so live user XP and leaderboards update immediately
    try {
      cache.clearPattern(`captain_picks_${matchId}`);
      cache.clearPattern(`match_${matchId}`);
      cache.clearPattern('user_');
      cache.clearPattern('leaderboard');
      cache.clearPattern('league_');
      cache.clearPattern('matches_');
      cache.clearPattern('achievements:');
      cache.clearPattern('career_dashboard_');
      cache.clearPattern('player_profile_');
    } catch (cacheErr) {
      console.error('Failed to invalidate cache after captain pick:', cacheErr);
    }


    ctx.body = {
      success: true,
      message: 'Captain pick saved'
    };
  } catch (err) {
    console.error('Submit captain pick error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to submit captain pick' };
  }
};

// Get match prediction — team strength analysis based on player XP
export const getMatchPrediction = async (ctx: Context) => {
  const { matchId } = ctx.params;

  if (!ctx.state.user) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  try {
    // Load match with team players
    const match = await Match.findByPk(matchId, {
      include: [
        { model: User, as: 'homeTeamUsers', attributes: ['id', 'xp'] },
        { model: User, as: 'awayTeamUsers', attributes: ['id', 'xp'] },
      ],
    });

    if (!match) {
      ctx.body = { success: true, available: false, reason: 'MATCH_NOT_FOUND' };
      return;
    }

    const homePlayers: any[] = (match as any).homeTeamUsers || [];
    const awayPlayers: any[] = (match as any).awayTeamUsers || [];

    // Match number within the league
    let matchNumber: number | null = null;
    if (match.leagueId) {
      const leagueMatches = await Match.findAll({
        where: {
          leagueId: match.leagueId,
          deleted: false,
          archived: false
        },
        attributes: ['id'],
        order: [['createdAt', 'ASC']],
      });
      const idx = leagueMatches.findIndex((m: any) => String(m.id) === String(matchId));
      if (idx >= 0) matchNumber = idx + 1;
    }

    // Need at least 1 player on each side
    if (homePlayers.length === 0 || awayPlayers.length === 0) {
      ctx.body = {
        success: true,
        available: false,
        matchNumber,
        reason: 'NO_SELECTED_PLAYERS',
      };
      return;
    }

    const homePlayerIds = homePlayers.map(p => String(p.id));
    const awayPlayerIds = awayPlayers.map(p => String(p.id));

    const prediction = await calculateMatchupPrediction(
      match.leagueId || null,
      match.seasonId || null,
      homePlayerIds,
      awayPlayerIds,
      match.id,
      (match as any).removed
    );

    try {
      await (match as any).update({
        homeWinPct: prediction.matchupPct,
        awayWinPct: 100 - prediction.matchupPct,
      });
    } catch (persistErr) {
      console.warn('Could not persist match prediction snapshot:', persistErr);
    }

    ctx.body = {
      success: true,
      available: true,
      matchNumber,
      home: {
        average: Math.round(prediction.homeAvg * 100) / 100,
        total: prediction.homeSum,
        count: prediction.homeCount,
        winPct: prediction.matchupPct
      },
      away: {
        average: Math.round(prediction.awayAvg * 100) / 100,
        total: prediction.awaySum,
        count: prediction.awayCount,
        winPct: 100 - prediction.matchupPct
      },
      matchupPct: prediction.matchupPct,
      predicted: prediction.predicted,
      predictedScore: prediction.predictedScore,
      playerAverages: prediction.playerAverages || {},
    };
  } catch (err) {
    console.error('Get prediction error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to fetch prediction' };
  }
};

// Submit match prediction (supports both goal predictions and team strength analysis)
export const submitMatchPrediction = async (ctx: Context) => {
  const { matchId } = ctx.params;
  const body = ctx.request.body as {
    homeGoals?: number | string;
    awayGoals?: number | string;
    homeIds?: string[];
    awayIds?: string[];
    homeTotal?: number;
    awayTotal?: number;
  };

  if (!ctx.state.user) {
    ctx.throw(401, 'Unauthorized');
    return;
  }

  const userId = ctx.state.user.userId;

  // Check if this is a team strength analysis request (homeIds/awayIds provided)
  if (body.homeIds !== undefined || body.awayIds !== undefined) {
    try {
      const match = await Match.findByPk(matchId, {
        attributes: ['id', 'status', 'homeWinPct', 'awayWinPct', 'leagueId', 'seasonId', 'removed']
      });

      if (!match) {
        ctx.status = 404;
        ctx.body = { success: false, message: 'Match not found' };
        return;
      }

      const homeIds = body.homeIds || [];
      const awayIds = body.awayIds || [];
      const customRemoved = (body as any).removed || (match as any).removed || { home: [], away: [] };

      const prediction = await calculateMatchupPrediction(
        match.leagueId || null,
        match.seasonId || null,
        homeIds,
        awayIds,
        match.id,
        customRemoved
      );

      await (match as any).update({
        homeWinPct: prediction.matchupPct,
        awayWinPct: 100 - prediction.matchupPct,
      });

      ctx.body = {
        success: true,
        matchupPct: prediction.matchupPct,
        home: {
          average: prediction.homeAvg,
          winPct: prediction.matchupPct
        },
        away: {
          average: prediction.awayAvg,
          winPct: 100 - prediction.matchupPct
        },
        predicted: prediction.predicted,
        predictedScore: prediction.predictedScore,
      };
      return;
    } catch (err) {
      console.error('Team strength analysis error:', err);
      ctx.status = 500;
      ctx.body = { success: false, message: 'Failed to calculate team strength' };
      return;
    }
  }

  // Otherwise, handle goal prediction
  const homeGoals = typeof body.homeGoals === 'number' ? body.homeGoals : parseInt(String(body.homeGoals), 10);
  const awayGoals = typeof body.awayGoals === 'number' ? body.awayGoals : parseInt(String(body.awayGoals), 10);

  if (isNaN(homeGoals) || isNaN(awayGoals)) {
    ctx.throw(400, 'homeGoals and awayGoals must be valid numbers');
    return;
  }

  try {
    const MatchPrediction = (models as any).MatchPrediction;
    if (!MatchPrediction) {
      ctx.throw(404, 'MatchPrediction model not found');
      return;
    }
    const [prediction, created] = await MatchPrediction.findOrCreate({
      where: { matchId, userId },
      defaults: { matchId, userId, homeGoals, awayGoals, correct: false }
    });

    if (!created) {
      await prediction.update({ homeGoals, awayGoals });
    }

    ctx.body = {
      success: true,
      message: 'Prediction submitted',
      prediction: { homeGoals, awayGoals }
    };
  } catch (err) {
    console.error('Submit prediction error', err);
    ctx.status = 500;
    ctx.body = { success: false, message: 'Failed to submit prediction' };
  }
};

// ============================================================================
// DEBUG: Get XP breakdown for a match - shows who got what XP and why
// ============================================================================
export const getMatchXPBreakdown = async (ctx: Context) => {
  const { matchId } = ctx.params;

  console.log('📊 [XP DEBUG] Getting XP breakdown for match:', matchId);

  try {
    // 1. Get match details
    const match = await sequelize.query(`
      SELECT m.id, m."homeTeamGoals", m."awayTeamGoals", m.status,
             m."homeCaptainId", m."awayCaptainId",
             m."homeDefensiveImpactId", m."awayDefensiveImpactId",
             m."homeMentalityId", m."awayMentalityId",
             m."homeTeamName", m."awayTeamName"
      FROM "Matches" m
      WHERE m.id = :matchId
    `, {
      replacements: { matchId },
      type: QueryTypes.SELECT
    });

    if (!match || match.length === 0) {
      ctx.status = 404;
      ctx.body = { success: false, message: 'Match not found' };
      return;
    }

    const matchData = match[0] as any;
    console.log('📊 [XP DEBUG] Match data:', matchData);

    // 2. Determine match result
    const homeGoals = matchData.homeTeamGoals || 0;
    const awayGoals = matchData.awayTeamGoals || 0;
    let matchResult = 'draw';
    if (homeGoals > awayGoals) matchResult = 'home_win';
    else if (awayGoals > homeGoals) matchResult = 'away_win';

    // 3. Get all match statistics for this match
    const stats = await sequelize.query(`
      SELECT
        ms.id,
        ms.user_id AS "userId",
        ms.match_id AS "matchId",
        COALESCE(ms.goals, 0) AS goals,
        COALESCE(ms.assists, 0) AS assists,
        COALESCE(ms.clean_sheets, 0) AS "cleanSheets",
        COALESCE(ms.penalties, 0) AS penalties,
        COALESCE(ms.free_kicks, 0) AS "freeKicks",
        COALESCE(ms.defence, 0) AS defence,
        COALESCE(ms.impact, 0) AS impact,
        COALESCE(ms.xp_awarded, 0) AS "xp_awarded",
        COALESCE(ms.xp_awarded, 0) AS "xpAwarded",
        u."firstName",
        u."lastName",
        COALESCE(u.xp, 0) AS "currentUserXP"
      FROM match_statistics ms
      JOIN users u ON ms.user_id = u.id
      WHERE ms.match_id = :matchId
    `, {
      replacements: { matchId },
      type: QueryTypes.SELECT
    });

    console.log('📊 [XP DEBUG] Found stats for', stats.length, 'players');

    // 4. Get home and away team users
    const homeUsers = await sequelize.query(`
      SELECT u.id, u."firstName", u."lastName", u.xp
      FROM users u
      JOIN "UserHomeMatches" uhm ON u.id = uhm."userId"
      WHERE uhm."matchId" = :matchId
    `, {
      replacements: { matchId },
      type: QueryTypes.SELECT
    });

    const awayUsers = await sequelize.query(`
      SELECT u.id, u."firstName", u."lastName", u.xp
      FROM users u
      JOIN "UserAwayMatches" uam ON u.id = uam."userId"
      WHERE uam."matchId" = :matchId
    `, {
      replacements: { matchId },
      type: QueryTypes.SELECT
    });

    // 5. Get MOTM votes
    const votes = await sequelize.query(`
      SELECT v.*, 
             voter."firstName" as "voterFirstName", voter."lastName" as "voterLastName",
             voted."firstName" as "votedFirstName", voted."lastName" as "votedLastName"
      FROM "Votes" v
      JOIN users voter ON v."voterId" = voter.id
      JOIN users voted ON v."votedForId" = voted.id
      WHERE v."matchId" = :matchId AND (v.category IS NULL OR v.category = 'motm')
    `, {
      replacements: { matchId },
      type: QueryTypes.SELECT
    });

    // 6. Count votes per player
    const voteCountMap: Record<string, number> = {};
    for (const v of votes as any[]) {
      const votedId = String(v.votedForId);
      voteCountMap[votedId] = (voteCountMap[votedId] || 0) + 1;
    }

    // Find MOTM winner (most votes)
    let motmWinnerId: string | null = null;
    let maxVotes = 0;
    for (const [userId, count] of Object.entries(voteCountMap)) {
      if (count > maxVotes) {
        maxVotes = count;
        motmWinnerId = userId;
      }
    }

    // 7. XP Points Table (shared source of truth)
    const xpTable = xpPointsTable;

    // 8. Build detailed breakdown for each player
    const playerBreakdown: any[] = [];

    // Process home team
    for (const user of homeUsers as any[]) {
      const userId = String(user.id);
      const playerStats = (stats as any[]).find(s => String(s.userId) === userId);
      const isWinningTeam = matchResult === 'home_win';
      const isLosingTeam = matchResult === 'away_win';
      const isDraw = matchResult === 'draw';

      const breakdown: any = {
        id: userId,
        name: `${user.firstName} ${user.lastName}`,
        team: 'home',
        currentXP: user.xp,
        xpAwardedInMatch: playerStats?.xp_awarded || 0,
        stats: playerStats ? {
          goals: playerStats.goals || 0,
          assists: playerStats.assists || 0,
          cleanSheets: playerStats.cleanSheets || 0
        } : null,
        xpBreakdown: {
          teamResult: {
            type: isWinningTeam ? 'WIN' : (isDraw ? 'DRAW' : 'LOSS'),
            xp: isWinningTeam ? xpTable.winningTeam : (isDraw ? xpTable.draw : xpTable.losingTeam)
          },
          goals: playerStats ? {
            count: playerStats.goals || 0,
            xpPerGoal: isWinningTeam ? xpTable.goal.win : xpTable.goal.lose,
            totalXP: (playerStats.goals || 0) * (isWinningTeam ? xpTable.goal.win : xpTable.goal.lose)
          } : null,
          assists: playerStats ? {
            count: playerStats.assists || 0,
            xpPerAssist: isWinningTeam ? xpTable.assist.win : xpTable.assist.lose,
            totalXP: (playerStats.assists || 0) * (isWinningTeam ? xpTable.assist.win : xpTable.assist.lose)
          } : null,
          cleanSheets: playerStats ? {
            count: playerStats.cleanSheets || 0,
            xpPerCleanSheet: xpTable.cleanSheet,
            totalXP: (playerStats.cleanSheets || 0) * xpTable.cleanSheet
          } : null,
          motmVotes: {
            received: voteCountMap[userId] || 0,
            xpPerVote: isWinningTeam ? xpTable.motmVote.win : xpTable.motmVote.lose,
            totalXP: (voteCountMap[userId] || 0) * (isWinningTeam ? xpTable.motmVote.win : xpTable.motmVote.lose)
          },
          motmWinner: {
            selected: motmWinnerId === userId,
            xp: motmWinnerId === userId ? (isWinningTeam ? xpTable.motm.win : xpTable.motm.lose) : 0
          },
          captainPicks: {
            defensiveImpact: String(matchData.homeDefensiveImpactId) === userId ? {
              selected: true,
              xp: isWinningTeam ? xpTable.defensiveImpact.win : xpTable.defensiveImpact.lose
            } : null,
            mentality: String(matchData.homeMentalityId) === userId ? {
              selected: true,
              xp: isWinningTeam ? xpTable.mentality.win : xpTable.mentality.lose
            } : null
          }
        },
        calculatedTotalXP: 0
      };

      // Calculate total
      let total = breakdown.xpBreakdown.teamResult.xp;
      if (breakdown.xpBreakdown.goals) total += breakdown.xpBreakdown.goals.totalXP;
      if (breakdown.xpBreakdown.assists) total += breakdown.xpBreakdown.assists.totalXP;
      if (breakdown.xpBreakdown.cleanSheets) total += breakdown.xpBreakdown.cleanSheets.totalXP;
      total += breakdown.xpBreakdown.motmVotes.totalXP;
      total += breakdown.xpBreakdown.motmWinner.xp;
      if (breakdown.xpBreakdown.captainPicks.defensiveImpact) total += breakdown.xpBreakdown.captainPicks.defensiveImpact.xp;
      if (breakdown.xpBreakdown.captainPicks.mentality) total += breakdown.xpBreakdown.captainPicks.mentality.xp;
      breakdown.calculatedTotalXP = total;

      playerBreakdown.push(breakdown);
    }

    // Process away team
    for (const user of awayUsers as any[]) {
      const userId = String(user.id);
      const playerStats = (stats as any[]).find(s => String(s.userId) === userId);
      const isWinningTeam = matchResult === 'away_win';
      const isLosingTeam = matchResult === 'home_win';
      const isDraw = matchResult === 'draw';

      const breakdown: any = {
        id: userId,
        name: `${user.firstName} ${user.lastName}`,
        team: 'away',
        currentXP: user.xp,
        xpAwardedInMatch: playerStats?.xp_awarded || 0,
        stats: playerStats ? {
          goals: playerStats.goals || 0,
          assists: playerStats.assists || 0,
          cleanSheets: playerStats.cleanSheets || 0
        } : null,
        xpBreakdown: {
          teamResult: {
            type: isWinningTeam ? 'WIN' : (isDraw ? 'DRAW' : 'LOSS'),
            xp: isWinningTeam ? xpTable.winningTeam : (isDraw ? xpTable.draw : xpTable.losingTeam)
          },
          goals: playerStats ? {
            count: playerStats.goals || 0,
            xpPerGoal: isWinningTeam ? xpTable.goal.win : xpTable.goal.lose,
            totalXP: (playerStats.goals || 0) * (isWinningTeam ? xpTable.goal.win : xpTable.goal.lose)
          } : null,
          assists: playerStats ? {
            count: playerStats.assists || 0,
            xpPerAssist: isWinningTeam ? xpTable.assist.win : xpTable.assist.lose,
            totalXP: (playerStats.assists || 0) * (isWinningTeam ? xpTable.assist.win : xpTable.assist.lose)
          } : null,
          cleanSheets: playerStats ? {
            count: playerStats.cleanSheets || 0,
            xpPerCleanSheet: xpTable.cleanSheet,
            totalXP: (playerStats.cleanSheets || 0) * xpTable.cleanSheet
          } : null,
          motmVotes: {
            received: voteCountMap[userId] || 0,
            xpPerVote: isWinningTeam ? xpTable.motmVote.win : xpTable.motmVote.lose,
            totalXP: (voteCountMap[userId] || 0) * (isWinningTeam ? xpTable.motmVote.win : xpTable.motmVote.lose)
          },
          motmWinner: {
            selected: motmWinnerId === userId,
            xp: motmWinnerId === userId ? (isWinningTeam ? xpTable.motm.win : xpTable.motm.lose) : 0
          },
          captainPicks: {
            defensiveImpact: String(matchData.awayDefensiveImpactId) === userId ? {
              selected: true,
              xp: isWinningTeam ? xpTable.defensiveImpact.win : xpTable.defensiveImpact.lose
            } : null,
            mentality: String(matchData.awayMentalityId) === userId ? {
              selected: true,
              xp: isWinningTeam ? xpTable.mentality.win : xpTable.mentality.lose
            } : null
          }
        },
        calculatedTotalXP: 0
      };

      // Calculate total
      let total = breakdown.xpBreakdown.teamResult.xp;
      if (breakdown.xpBreakdown.goals) total += breakdown.xpBreakdown.goals.totalXP;
      if (breakdown.xpBreakdown.assists) total += breakdown.xpBreakdown.assists.totalXP;
      if (breakdown.xpBreakdown.cleanSheets) total += breakdown.xpBreakdown.cleanSheets.totalXP;
      total += breakdown.xpBreakdown.motmVotes.totalXP;
      total += breakdown.xpBreakdown.motmWinner.xp;
      if (breakdown.xpBreakdown.captainPicks.defensiveImpact) total += breakdown.xpBreakdown.captainPicks.defensiveImpact.xp;
      if (breakdown.xpBreakdown.captainPicks.mentality) total += breakdown.xpBreakdown.captainPicks.mentality.xp;
      breakdown.calculatedTotalXP = total;

      playerBreakdown.push(breakdown);
    }

    ctx.body = {
      success: true,
      matchId,
      matchInfo: {
        homeTeam: matchData.homeTeamName,
        awayTeam: matchData.awayTeamName,
        homeGoals,
        awayGoals,
        result: matchResult,
        status: matchData.status,
        homeCaptainId: matchData.homeCaptainId,
        awayCaptainId: matchData.awayCaptainId,
        captainPicks: {
          homeDefensiveImpactId: matchData.homeDefensiveImpactId,
          awayDefensiveImpactId: matchData.awayDefensiveImpactId,
          homeMentalityId: matchData.homeMentalityId,
          awayMentalityId: matchData.awayMentalityId
        }
      },
      xpPointsTable: xpTable,
      // Includes both individual MOTM vote XP and MOTM winner bonus
      votes: votes,
      voteCountByPlayer: voteCountMap,
      homeTeamPlayers: homeUsers,
      awayTeamPlayers: awayUsers,
      playerXPBreakdown: playerBreakdown,
      players: playerBreakdown,
      summary: {
        totalPlayersWithStats: stats.length,
        totalVotes: (votes as any[]).length
      }
    };

  } catch (err) {
    console.error('📊 [XP DEBUG] Error:', err);
    ctx.status = 500;
    ctx.body = {
      success: false,
      message: 'Failed to get XP breakdown',
      error: err instanceof Error ? err.message : String(err)
    };
  }
};

// Real-time Match XP Preview Endpoint (Server-Side Calculation)
export const previewMatchXP = async (ctx: Context) => {
  const { matchId } = ctx.params;
  const body = (ctx.request.body as any) || {};

  try {
    const homeTeamGoals = Number(body.homeTeamGoals ?? 0);
    const awayTeamGoals = Number(body.awayTeamGoals ?? 0);
    const playerStatsList = Array.isArray(body.stats) ? body.stats : [];

    let matchResult = 'draw';
    if (homeTeamGoals > awayTeamGoals) matchResult = 'home_win';
    else if (awayTeamGoals > homeTeamGoals) matchResult = 'away_win';

    const xpTable = xpPointsTable;

    const previews = playerStatsList.map((ps: any) => {
      const isHome = ps.team === 'home';
      const isWin = isHome ? matchResult === 'home_win' : matchResult === 'away_win';
      const isDraw = matchResult === 'draw';

      const teamResultType = isWin ? 'WIN' : (isDraw ? 'DRAW' : 'LOSS');
      const teamResultXP = isWin ? xpTable.winningTeam : (isDraw ? xpTable.draw : xpTable.losingTeam);

      const goals = Math.max(0, Number(ps.goals || 0));
      const assists = Math.max(0, Number(ps.assists || 0));
      const cleanSheets = Math.max(0, Number(ps.cleanSheets || 0));
      const motmVotes = Math.max(0, Number(ps.motmVotes || 0));
      const isMotmWinner = ps.isMotmWinner === true;
      const finalIsDef = ps.isDefensiveImpact === true;
      const finalMent = ps.isMentalityPick === true;

      const goalXP = goals * (isWin ? xpTable.goal.win : xpTable.goal.lose);
      const assistXP = assists * (isWin ? xpTable.assist.win : xpTable.assist.lose);
      const cleanSheetXP = cleanSheets * xpTable.cleanSheet;
      const motmVoteXP = motmVotes * (isWin ? xpTable.motmVote.win : xpTable.motmVote.lose);
      const motmWinnerXP = isMotmWinner ? (isWin ? xpTable.motm.win : xpTable.motm.lose) : 0;
      const defXP = finalIsDef ? (isWin ? xpTable.defensiveImpact.win : xpTable.defensiveImpact.lose) : 0;
      const mentXP = finalMent ? (isWin ? xpTable.mentality.win : xpTable.mentality.lose) : 0;

      const calculatedTotalXP = teamResultXP + goalXP + assistXP + cleanSheetXP + motmVoteXP + motmWinnerXP + defXP + mentXP;

      return {
        userId: ps.userId,
        calculatedTotalXP,
        teamResultType,
        teamResultXP,
        goalXP,
        assistXP,
        cleanSheetXP,
        motmVoteXP,
        motmWinnerXP,
        defensiveImpactXP: defXP,
        mentalityXP: mentXP,
      };
    });

    ctx.body = {
      success: true,
      matchId,
      matchResult,
      previews,
    };
  } catch (err) {
    ctx.status = 500;
    ctx.body = {
      success: false,
      message: 'Failed to preview XP',
      error: err instanceof Error ? err.message : String(err)
    };
  }
};


// Export all functions
export {
  // All exported above
};

