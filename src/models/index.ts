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

// Helper to clear player-related caches
const clearPlayerCaches = () => {
  try {
    cache.clearPattern('player_profile_');
    cache.clearPattern('player_trophies_');
    cache.clearPattern('achievements:');
    cache.clearPattern('user_achievements_');
    cache.clearPattern('user_global_stats_');
    cache.clearPattern('trophy_room_v2_');
  } catch (err) {
    console.error('Failed to clear player caches:', err);
  }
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
    try { clearPlayerCaches(); } catch { }
    try { clearLeagueCompletionCache(instance.leagueId); } catch { }
    try {
      const payload = JSON.stringify({ id: instance.id, leagueId: instance.leagueId, status: instance.status });
      sequelize.query("NOTIFY match_updates, '" + payload.replace(/'/g, "''") + "'");
    } catch { }
    realtime.broadcast('match-created', {
      id: instance.id,
      leagueId: instance.leagueId,
      status: instance.status,
      date: instance.date,
    });
  });
  Match.addHook('afterUpdate', (instance: any) => {
    try { invalidateServerCache('/matches'); invalidateServerCache('/leagues'); } catch { }
    try { clearPlayerCaches(); } catch { }
    try { clearLeagueCompletionCache(instance.leagueId); } catch { }
    try {
      const payload = JSON.stringify({ id: instance.id, leagueId: instance.leagueId, status: instance.status });
      sequelize.query("NOTIFY match_updates, '" + payload.replace(/'/g, "''") + "'");
    } catch { }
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
    try { clearPlayerCaches(); } catch { }
    try { clearLeagueCompletionCache(instance.leagueId); } catch { }
    try {
      const payload = JSON.stringify({ id: instance.id, leagueId: instance.leagueId, deleted: true });
      sequelize.query("NOTIFY match_updates, '" + payload.replace(/'/g, "''") + "'");
    } catch { }
    realtime.broadcast('match-deleted', { id: instance.id, leagueId: instance.leagueId });
  });

  League.addHook('afterCreate', (l: any) => {
    try { invalidateServerCache('/leagues'); } catch { }
    try { clearPlayerCaches(); } catch { }
    try {
      const payload = JSON.stringify({ id: l.id, name: l.name });
      sequelize.query("NOTIFY league_updates, '" + payload.replace(/'/g, "''") + "'");
    } catch { }
    realtime.broadcast('league-created', { id: l.id, name: l.name });
  });
  League.addHook('afterUpdate', (l: any) => {
    try { invalidateServerCache('/leagues'); } catch { }
    try { clearPlayerCaches(); } catch { }
    try {
      const payload = JSON.stringify({ id: l.id, name: l.name });
      sequelize.query("NOTIFY league_updates, '" + payload.replace(/'/g, "''") + "'");
    } catch { }
    realtime.broadcast('league-updated', { id: l.id, name: l.name });
  });
  League.addHook('afterDestroy', (l: any) => {
    try { invalidateServerCache('/leagues'); invalidateServerCache('/matches'); } catch { }
    try { clearPlayerCaches(); } catch { }
    try {
      const payload = JSON.stringify({ id: l.id, deleted: true });
      sequelize.query("NOTIFY league_updates, '" + payload.replace(/'/g, "''") + "'");
    } catch { }
    realtime.broadcast('league-deleted', { id: l.id });
  });

  Notification.addHook('afterCreate', (n: any) => {
    realtime.broadcast('notification-created', { id: n.id, user_id: n.user_id, type: n.type });
  });

  // Votes affect leaderboard and match vote tallies
  Vote.addHook('afterCreate', (v: any) => {
    try { invalidateServerCache('/leaderboard'); invalidateServerCache('/matches'); } catch { }
    try { clearPlayerCaches(); } catch { }
    try {
      const payload = JSON.stringify({ matchId: v.matchId || v.match_id, voterId: v.voterId || v.voter_id, votedForId: v.votedForId || v.voted_for_id });
      sequelize.query("NOTIFY vote_updates, '" + payload.replace(/'/g, "''") + "'");
    } catch { }
    realtime.broadcast('vote-updated', {
      matchId: v.matchId || v.match_id,
      voterId: v.voterId || v.voter_id,
      votedForId: v.votedForId || v.voted_for_id,
      action: 'created'
    });
  });
  Vote.addHook('afterDestroy', (v: any) => {
    try { invalidateServerCache('/leaderboard'); invalidateServerCache('/matches'); } catch { }
    try { clearPlayerCaches(); } catch { }
    try {
      const payload = JSON.stringify({ matchId: v.matchId || v.match_id, voterId: v.voterId || v.voter_id, votedForId: v.votedForId || v.voted_for_id, deleted: true });
      sequelize.query("NOTIFY vote_updates, '" + payload.replace(/'/g, "''") + "'");
    } catch { }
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
    try { clearPlayerCaches(); } catch { }
    try {
      const match = await Match.findByPk(s.match_id || s.matchId, { attributes: ['leagueId'] });
      if (match && match.leagueId) {
        clearLeagueCompletionCache(match.leagueId);
      }
    } catch (err) {
      console.error('Failed to invalidate league completion cache on match statistics create:', err);
    }
    try {
      const payload = JSON.stringify({ matchId: s.matchId || s.match_id, playerId: s.userId || s.user_id, action: 'created' });
      sequelize.query("NOTIFY stats_updates, '" + payload.replace(/'/g, "''") + "'");
    } catch { }
    realtime.broadcast('match-stats-updated', {
      matchId: s.matchId || s.match_id,
      playerId: s.userId || s.user_id,
      action: 'created'
    });
  });
  MatchStatistics.addHook('afterUpdate', async (s: any) => {
    try { invalidateServerCache('/players'); invalidateServerCache('/world-ranking'); invalidateServerCache('/matches'); } catch { }
    try { clearPlayerCaches(); } catch { }
    try {
      const match = await Match.findByPk(s.match_id || s.matchId, { attributes: ['leagueId'] });
      if (match && match.leagueId) {
        clearLeagueCompletionCache(match.leagueId);
      }
    } catch (err) {
      console.error('Failed to invalidate league completion cache on match statistics update:', err);
    }
    try {
      const payload = JSON.stringify({ matchId: s.matchId || s.match_id, playerId: s.userId || s.user_id, action: 'updated' });
      sequelize.query("NOTIFY stats_updates, '" + payload.replace(/'/g, "''") + "'");
    } catch { }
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