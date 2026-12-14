import { DataTypes, Model, Optional, Sequelize } from 'sequelize';

export interface NotificationPreferenceAttributes {
  id: string;
  user_id: string;
  match_reminders: boolean;
  stats_reminders: boolean;
  achievements: boolean;
  created_at: Date;
  updated_at: Date;
}

type NotificationPreferenceCreationAttributes = Optional<
  NotificationPreferenceAttributes,
  'id' | 'match_reminders' | 'stats_reminders' | 'achievements' | 'created_at' | 'updated_at'
>;

/**
 * Per-user push notification category switches.
 * No row = all categories on (defaults); a row is only created
 * when the user first changes a preference.
 */
export class NotificationPreference
  extends Model<NotificationPreferenceAttributes, NotificationPreferenceCreationAttributes>
  implements NotificationPreferenceAttributes
{
  public id!: string;
  public user_id!: string;
  public match_reminders!: boolean;
  public stats_reminders!: boolean;
  public achievements!: boolean;
  public created_at!: Date;
  public updated_at!: Date;

  static initModel(sequelizeInstance: Sequelize) {
    NotificationPreference.init(
      {
        id: {
          type: DataTypes.UUID,
          defaultValue: DataTypes.UUIDV4,
          primaryKey: true,
        },
        user_id: {
          type: DataTypes.UUID,
          allowNull: false,
          unique: true,
        },
        match_reminders: {
          type: DataTypes.BOOLEAN,
          allowNull: false,
          defaultValue: true,
        },
        stats_reminders: {
          type: DataTypes.BOOLEAN,
          allowNull: false,
          defaultValue: true,
        },
        achievements: {
          type: DataTypes.BOOLEAN,
          allowNull: false,
          defaultValue: true,
        },
        created_at: {
          type: DataTypes.DATE,
          allowNull: false,
          defaultValue: DataTypes.NOW,
        },
        updated_at: {
          type: DataTypes.DATE,
          allowNull: false,
          defaultValue: DataTypes.NOW,
        },
      },
      {
        sequelize: sequelizeInstance,
        tableName: 'notification_preferences',
        underscored: true,
        timestamps: true,
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      }
    );
    return NotificationPreference;
  }
}

export default NotificationPreference;
