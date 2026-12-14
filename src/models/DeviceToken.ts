import { DataTypes, Model, Optional, Sequelize } from 'sequelize';

export interface DeviceTokenAttributes {
  id: string;
  user_id: string;
  token: string;
  platform: string;
  last_seen_at: Date;
  created_at: Date;
  updated_at: Date;
}

type DeviceTokenCreationAttributes = Optional<
  DeviceTokenAttributes,
  'id' | 'last_seen_at' | 'created_at' | 'updated_at'
>;

/**
 * FCM registration tokens, one row per device/browser.
 * A token is unique across users: on a shared device the row is
 * reassigned to whoever registers it most recently.
 */
export class DeviceToken
  extends Model<DeviceTokenAttributes, DeviceTokenCreationAttributes>
  implements DeviceTokenAttributes
{
  public id!: string;
  public user_id!: string;
  public token!: string;
  public platform!: string;
  public last_seen_at!: Date;
  public created_at!: Date;
  public updated_at!: Date;

  static initModel(sequelizeInstance: Sequelize) {
    DeviceToken.init(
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
        token: {
          type: DataTypes.STRING,
          allowNull: false,
          unique: true,
        },
        platform: {
          type: DataTypes.STRING,
          allowNull: false,
        },
        last_seen_at: {
          type: DataTypes.DATE,
          allowNull: false,
          defaultValue: DataTypes.NOW,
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
        tableName: 'device_tokens',
        underscored: true,
        timestamps: true,
        createdAt: 'created_at',
        updatedAt: 'updated_at',
        indexes: [{ fields: ['user_id'] }],
      }
    );
    return DeviceToken;
  }
}

export default DeviceToken;
