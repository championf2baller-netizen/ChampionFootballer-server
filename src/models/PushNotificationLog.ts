import { DataTypes, Model, Optional, Sequelize } from 'sequelize';

export interface PushNotificationLogAttributes {
  id: string;
  user_id: string;
  category: string;
  type: string;
  dedupe_key: string;
  match_id?: string | null;
  title: string;
  body: string;
  created_at: Date;
  delivered_at?: Date | null;
}

type PushNotificationLogCreationAttributes = Optional<
  PushNotificationLogAttributes,
  'id' | 'match_id' | 'created_at' | 'delivered_at'
>;

/**
 * One row per push notification we have decided to send.
 * The unique (user_id, dedupe_key) index is the dedupe mechanism:
 * inserting the row first and catching the unique violation makes
 * "send at most once" safe across scheduler runs and restarts.
 * Rows are also used as the XP-tier baseline record (type 'tier_up').
 */
export class PushNotificationLog
  extends Model<PushNotificationLogAttributes, PushNotificationLogCreationAttributes>
  implements PushNotificationLogAttributes
{
  public id!: string;
  public user_id!: string;
  public category!: string;
  public type!: string;
  public dedupe_key!: string;
  public match_id?: string | null;
  public title!: string;
  public body!: string;
  public created_at!: Date;
  public delivered_at?: Date | null;

  static initModel(sequelizeInstance: Sequelize) {
    PushNotificationLog.init(
      {
        id: {
          type: DataTypes.UUID,
          defaultValue: DataTypes.UUIDV4,
          primaryKey: true,
        },
        user_id: {
          type: DataTypes.UUID,
          allowNull: false,
        },
        category: {
          type: DataTypes.STRING,
          allowNull: false,
        },
        type: {
          type: DataTypes.STRING,
          allowNull: false,
        },
        dedupe_key: {
          type: DataTypes.STRING,
          allowNull: false,
        },
        match_id: {
          type: DataTypes.UUID,
          allowNull: true,
        },
        title: {
          type: DataTypes.STRING,
          allowNull: false,
        },
        body: {
          type: DataTypes.TEXT,
          allowNull: false,
        },
        created_at: {
          type: DataTypes.DATE,
          allowNull: false,
          defaultValue: DataTypes.NOW,
        },
        delivered_at: {
          type: DataTypes.DATE,
          allowNull: true,
          defaultValue: null,
        },
      },
      {
        sequelize: sequelizeInstance,
        tableName: 'push_notification_log',
        underscored: true,
        timestamps: false,
        indexes: [
          {
            unique: true,
            fields: ['user_id', 'dedupe_key'],
            name: 'push_notification_log_user_dedupe_unique',
          },
        ],
      }
    );
    return PushNotificationLog;
  }
}

export default PushNotificationLog;
