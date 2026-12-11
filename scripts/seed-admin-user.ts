import 'dotenv/config';
import argon2 from 'argon2';
import mysql from 'mysql2/promise';

const required = (name: string) => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

const email = required('ADMIN_EMAIL').toLowerCase();
const password = process.env.ADMIN_PASSWORD;
const name = required('ADMIN_NAME');

if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  throw new Error('ADMIN_EMAIL must be a valid email address.');
}
if (!password || password.length < 12) {
  throw new Error('ADMIN_PASSWORD must contain at least 12 characters.');
}

const pool = mysql.createPool({
  host: process.env.DB_SERVER || 'localhost',
  port: process.env.DB_PORT ? Number(process.env.DB_PORT) : 3306,
  database: process.env.DB_DATABASE || 'sandypawscrm',
  user: required('DB_USER'),
  password: required('DB_PASSWORD'),
  charset: 'utf8mb4',
  namedPlaceholders: true,
  multipleStatements: false,
  waitForConnections: true,
  connectionLimit: 1,
});

try {
  const passwordHash = await argon2.hash(password);
  await pool.execute(
    `INSERT INTO Users (FullName,Email,PasswordHash,Department,Role,IsActive)
     VALUES (:name,:email,:passwordHash,'Administration','admin',1)
     ON DUPLICATE KEY UPDATE
       FullName=VALUES(FullName),
       PasswordHash=VALUES(PasswordHash),
       Department=VALUES(Department),
       Role=VALUES(Role),
       IsActive=VALUES(IsActive)`,
    { name, email, passwordHash },
  );
  console.log(`Admin account provisioned for ${email}.`);
} finally {
  await pool.end();
}
