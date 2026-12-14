import Router from '@koa/router';
import { required } from '../modules/auth';
import {
  getUserNotifications,
  markNotificationAsRead,
  deleteNotification,
  handleSeasonAction,
  registerPushDevice,
  removePushDevice,
  getNotificationPreferences,
  updateNotificationPreferences
} from '../controllers/notificationController';

const router = new Router({ prefix: '/notifications' });

// GET /notifications - Fetch user's notifications
router.get('/', required, getUserNotifications);

// Push notifications: device registration + category preferences
// POST /notifications/devices - Register an FCM token for this user
router.post('/devices', required, registerPushDevice);

// POST /notifications/devices/remove - Unregister an FCM token (logout)
router.post('/devices/remove', required, removePushDevice);

// GET /notifications/preferences - Push category switches (defaults all on)
router.get('/preferences', required, getNotificationPreferences);

// PUT /notifications/preferences - Update any subset of the switches
router.put('/preferences', required, updateNotificationPreferences);

// PATCH /notifications/:id/read - Mark single notification as read
router.patch('/:id/read', required, markNotificationAsRead);

// DELETE /notifications/:id - Delete single notification
router.delete('/:id', required, deleteNotification);

// POST /notifications/:id/season-action - Handle join/decline season action
router.post('/:id/season-action', required, handleSeasonAction);

export default router;
