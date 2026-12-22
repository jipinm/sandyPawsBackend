import 'dotenv/config';
import argon2 from 'argon2';
import mysql from 'mysql2/promise';

const server = process.env.DB_SERVER ?? 'localhost';
const port = process.env.DB_PORT ? Number(process.env.DB_PORT) : 3306;
const database = process.env.DB_DATABASE ?? 'sandypawscrm';
const user = process.env.DB_USER;
const appPassword = process.env.DB_PASSWORD;
const email = process.env.DEMO_EMAIL ?? 'supervisor@sandypaws.example';
const demoPassword = process.env.DEMO_PASSWORD ?? 'demo-password';

if (!user || !appPassword) throw new Error('DB_USER and DB_PASSWORD are required');

const pool = mysql.createPool({
  host: server,
  port,
  database,
  user,
  password: appPassword,
  charset: 'utf8mb4',
  namedPlaceholders: true,
});
const hash = await argon2.hash(demoPassword);
await pool.execute(
  `INSERT INTO users (FullName,Email,PasswordHash,Department,\`Role\`)
   SELECT 'Demo Supervisor', :email, :passwordHash, 'Operations', 'Supervisor'
   WHERE NOT EXISTS (SELECT 1 FROM users WHERE Email=:email)`,
  { email, passwordHash: hash },
);
await pool.end();
console.log(`Development user is ready: ${email}`);
