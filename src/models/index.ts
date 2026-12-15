import sequelize from '../config/database';
import User from './User';
import League from './League';
import Match from './Match';
import Season from './Season';
import { MatchAvailability } from './MatchAvailability';
import MatchStatistics from './MatchStatistics';
import Session from './Session';
import Vote from './Vote';
import MatchGuest from './MatchGuest';
import Notification from './Notification';
import { DeviceToken } from './DeviceToken';
import { NotificationPreference } from './NotificationPreference';
import { PushNotificationLog } from './PushNotificationLog';
import { MatchPlayerLayout } from './MatchPlayerLayout';
import StaticContent from './StaticContent';
import { realtime } from '../services/realtime';
import { invalidateCache as invalidateServerCache } from '../middleware/memoryCache';
import cache from '../utils/cache';

// Initialize models that need it
MatchAvailability.initModel(sequelize);
Notification.initModel(sequelize);
DeviceToken.initModel(sequelize);
NotificationPreference.initModel(sequelize);
PushNotificationLog.initModel(sequelize);


// Guests per match
Match.hasMany(MatchGuest, { as: 'guestPlayers', foreignKey: 'matchId', onDelete: 'CASCADE' });
MatchGuest.belongsTo(Match, { as: 'match', foreignKey: 'matchId' });

const models = { User, League, Match, Season, MatchGuest, MatchStatistics, Session, Vote, MatchAvailability, Notification, MatchPlayerLayout, StaticContent, DeviceToken, NotificationPreference, PushNotificationLog };

// MINIMAL associations to avoid conflicts
Match.hasMany(MatchAvailability, { as: 'availabilityRecords', foreignKey: 'match_id' });
MatchAvailability.belongsTo(Match, { as: 'matchRecord', foreignKey: 'match_id' });
MatchAvailability.belongsTo(User, { as: 'userRecord', foreignKey: 'user_id' });

// Handle associations if defined
Object.values(models).forEach((model: any) => {
  if (model.associate) {
    model.associate(models);
  }
});

export default models;
export { User, League, Match, Season, MatchGuest, MatchStatistics, Session, Vote, MatchAvailability, Notification, MatchPlayerLayout, StaticContent, DeviceToken, NotificationPreference, PushNotificationLog };

// Helper to clear player-related caches, scoped to the affected users
// and/or league when known (keys embed user/league ids). Previously every
// write wiped these caches for ALL users, so the next 20 requests all
// recomputed heavy profile/trophy data at once.
const PLAYER_CACHE_PREFIXES = [
  'player_profile_',
  'player_trophies_',
  'achievements:',
  'user_achievements_',
  'user_global_stats_',
  'trophy_room_v2_',
  'career_dashboard_',
];
const clearPlayerCaches = (scope?: { userIds?: Array<string | null | undefined>; leagueId?: string | null }) => {
  try {
    const userIds = (scope?.userIds || []).map((id) => String(id || '')).filter(Boolean);
    const leagueId = scope?.leagueId ? String(scope.leagueId) : '';
    if (userIds.length === 0 && !leagueId) {
      PLAYER_CACHE_PREFIXES.forEach((prefix) => cache.clearPattern(prefix));
      return;
    }
    cache.clearWhere((key) => {
      if (!PLAYER_CACHE_PREFIXES.some((prefix) => key.startsWith(prefix))) return false;
      if (leagueId && key.includes(leagueId)) return true;
      return userIds.some((uid) => key.includes(uid));
    });
    userIds.forEach((uid) => {
      cache.del(`user_achievements_${uid}`);
      cache.del(`user_global_stats_${uid}`);
    });
  } catch (err) {
    console.error('Failed to clear player caches:', err);
  }
};

// matchId -> leagueId lookup cache for stats hooks (avoids a DB query
// on every stats write).
const matchLeagueCache = new Map<string, string>();
const leagueIdForMatch = async (matchId: string): Promise<string | null> => {
  if (!matchId) return null;
  const cached = matchLeagueCache.get(matchId);
  if (cached) return cached;
  const match = await Match.findByPk(matchId, { attributes: ['leagueId'] });
  const leagueId = match?.leagueId ? String(match.leagueId) : null;
  if (leagueId) {
    if (matchLeagueCache.size >= 500) matchLeagueCache.clear();
    matchLeagueCache.set(matchId, leagueId);
  }
  return leagueId;
};

// Helper to clear league completion cache safely without static circular dependencies
const clearLeagueCompletionCache = (leagueId?: string) => {
  try {
    const { invalidateLeagueCompletionCache } = require('../utils/leagueCompletion');
    invalidateLeagueCompletionCache(leagueId);
  } catch (err) {
    console.error('Failed to invalidate league completion cache:', err);
  }
};

// Root-level realtime hooks (non-destructive): broadcast key entity changes
try {
  Match.addHook('afterCreate', (instance: any) => {
    try { invalidateServerCache('/matches'); invalidateServerCache('/leagues'); } catch { }
    try { clearPlayerCaches({ leagueId: instance.leagueId }); } catch { }
    try { clearLeagueCompletionCache(instance.leagueId); } catch { }
    realtime.broadcast('match-created', {
      id: instance.id,
      leagueId: instance.leagueId,
      status: instance.status,
      date: instance.date,
    });
  });
  Match.addHook('afterUpdate', (instance: any) => {
    try { invalidateServerCache('/matches'); invalidateServerCache('/leagues'); } catch { }
    try { clearPlayerCaches({ leagueId: instance.leagueId }); } catch { }
    try { clearLeagueCompletionCache(instance.leagueId); } catch { }
    realtime.broadcast('match-updated', {
      id: instance.id,
      leagueId: instance.leagueId,
      status: instance.status,
      date: instance.date,
      homeTeamGoals: instance.homeTeamGoals,
      awayTeamGoals: instance.awayTeamGoals,
    });
  });
  Match.addHook('afterDestroy', (instance: any) => {
    try { invalidateServerCache('/matches'); invalidateServerCache('/leagues'); } catch { }
    try { clearPlayerCaches({ leagueId: instance.leagueId }); } catch { }
    try { clearLeagueCompletionCache(instance.leagueId); } catch { }
    realtime.broadcast('match-deleted', { id: instance.id, leagueId: instance.leagueId });
  });

  League.addHook('afterCreate', (l: any) => {
    try { invalidateServerCache('/leagues'); } catch { }
    try { clearPlayerCaches({ leagueId: l.id }); } catch { }
    realtime.broadcast('league-created', { id: l.id, name: l.name });
  });
  League.addHook('afterUpdate', (l: any) => {
    try { invalidateServerCache('/leagues'); } catch { }
    try { clearPlayerCaches({ leagueId: l.id }); } catch { }
    realtime.broadcast('league-updated', { id: l.id, name: l.name });
  });
  League.addHook('afterDestroy', (l: any) => {
    try { invalidateServerCache('/leagues'); invalidateServerCache('/matches'); } catch { }
    try { clearPlayerCaches({ leagueId: l.id }); } catch { }
    realtime.broadcast('league-deleted', { id: l.id });
  });

  Notification.addHook('afterCreate', (n: any) => {
    realtime.broadcast('notification-created', { id: n.id, user_id: n.user_id, type: n.type });
  });

  // Votes affect leaderboard and match vote tallies
  Vote.addHook('afterCreate', (v: any) => {
    try { invalidateServerCache('/leaderboard'); invalidateServerCache('/matches'); } catch { }
    try { clearPlayerCaches({ userIds: [v.votedForId || v.voted_for_id, v.voterId || v.voter_id] }); } catch { }
    realtime.broadcast('vote-updated', {
      matchId: v.matchId || v.match_id,
      voterId: v.voterId || v.voter_id,
      votedForId: v.votedForId || v.voted_for_id,
      action: 'created'
    });
  });
  Vote.addHook('afterDestroy', (v: any) => {
    try { invalidateServerCache('/leaderboard'); invalidateServerCache('/matches'); } catch { }
    try { clearPlayerCaches({ userIds: [v.votedForId || v.voted_for_id, v.voterId || v.voter_id] }); } catch { }
    realtime.broadcast('vote-updated', {
      matchId: v.matchId || v.match_id,
      voterId: v.voterId || v.voter_id,
      votedForId: v.votedForId || v.voted_for_id,
      action: 'deleted'
    });
  });

  // Match statistics updates impact player stats, rankings, and match views
  MatchStatistics.addHook('afterCreate', async (s: any) => {
    try { invalidateServerCache('/players'); invalidateServerCache('/world-ranking'); invalidateServerCache('/matches'); } catch { }
    try { clearPlayerCaches({ userIds: [s.userId || s.user_id] }); } catch { }
    try {
      const leagueId = await leagueIdForMatch(String(s.match_id || s.matchId || ''));
      if (leagueId) {
        clearLeagueCompletionCache(leagueId);
      }
    } catch (err) {
      console.error('Failed to invalidate league completion cache on match statistics create:', err);
    }
    realtime.broadcast('match-stats-updated', {
      matchId: s.matchId || s.match_id,
      playerId: s.userId || s.user_id,
      action: 'created'
    });
  });
  MatchStatistics.addHook('afterUpdate', async (s: any) => {
    try { invalidateServerCache('/players'); invalidateServerCache('/world-ranking'); invalidateServerCache('/matches'); } catch { }
    try { clearPlayerCaches({ userIds: [s.userId || s.user_id] }); } catch { }
    try {
      const leagueId = await leagueIdForMatch(String(s.match_id || s.matchId || ''));
      if (leagueId) {
        clearLeagueCompletionCache(leagueId);
      }
    } catch (err) {
      console.error('Failed to invalidate league completion cache on match statistics update:', err);
    }
    realtime.broadcast('match-stats-updated', {
      matchId: s.matchId || s.match_id,
      playerId: s.userId || s.user_id,
      action: 'updated'
    });
  });

  Season.addHook('afterCreate', (s: any) => {
    try { clearLeagueCompletionCache(s.leagueId); } catch { }
  });
  Season.addHook('afterUpdate', (s: any) => {
    try { clearLeagueCompletionCache(s.leagueId); } catch { }
  });
  Season.addHook('afterDestroy', (s: any) => {
    try { clearLeagueCompletionCache(s.leagueId); } catch { }
  });
} catch (e) {
  // Hooks are best-effort; log but don't crash startup
  console.warn('[Realtime] Failed to attach model hooks:', e);
}