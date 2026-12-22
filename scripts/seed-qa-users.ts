import 'dotenv/config';
import argon2 from 'argon2';
import mysql from 'mysql2/promise';

const required = (name: string, fallback?: string) => {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

const pool = mysql.createPool({
  host: required('DB_SERVER', 'localhost'),
  port: process.env.DB_PORT ? Number(process.env.DB_PORT) : 3306,
  database: required('DB_DATABASE', 'sandypawscrm'),
  user: required('DB_USER'),
  password: required('DB_PASSWORD'),
  charset: 'utf8mb4',
  namedPlaceholders: true,
  multipleStatements: false,
  waitForConnections: true,
  connectionLimit: 2,
});

const qaUsers = [
  {
    email: 'accounts@sandypaws.qa',
    password: required('QA_ACCOUNTS_PASSWORD'),
    role: 'Accounts',
    name: 'QA Accounts Employee',
  },
  {
    email: 'operations@sandypaws.qa',
    password: required('QA_OPERATIONS_PASSWORD'),
    role: 'Operations',
    name: 'QA Operations Employee',
  },
  {
    email: 'disabled@sandypaws.qa',
    password: required('QA_DISABLED_PASSWORD'),
    role: 'Supervisor',
    name: 'QA Disabled Employee',
  },
] as const;

const connection = await pool.getConnection();
try {
  await connection.beginTransaction();

  const userIds = new Map<string, number>();
  for (const qaUser of qaUsers) {
    const passwordHash = await argon2.hash(qaUser.password);
    const isActive = qaUser.role === 'Supervisor' ? 0 : 1;
    await connection.execute(
      `INSERT INTO users
        (FullName,Email,PasswordHash,Department,Role,IsActive)
       VALUES
        (:name,:email,:passwordHash,'QA',:role,:isActive)
       ON DUPLICATE KEY UPDATE
        FullName=VALUES(FullName),
        PasswordHash=VALUES(PasswordHash),
        Department=VALUES(Department),
        Role=VALUES(Role),
        IsActive=VALUES(IsActive)`,
      {
        name: qaUser.name,
        email: qaUser.email,
        passwordHash,
        role: qaUser.role,
        isActive,
      },
    );

    const [rows] = await connection.execute(
      'SELECT UserId FROM users WHERE Email=:email LIMIT 1',
      { email: qaUser.email },
    );
    const row = (rows as Array<{ UserId: number }>)[0];
    if (!row) throw new Error(`QA user was not created: ${qaUser.email}`);
    userIds.set(qaUser.role, row.UserId);
  }

  const accountsUserId = userIds.get('Accounts');
  if (!accountsUserId) throw new Error('Accounts QA user ID is missing');

  let clientId: number;
  const [existingClientRows] = await connection.execute(
    'SELECT ClientId FROM clients WHERE ClientEmail=:email LIMIT 1',
    { email: 'qa-manager@sandypaws.qa' },
  );
  const existingClient = (existingClientRows as Array<{ ClientId: number }>)[0];
  if (existingClient) {
    clientId = existingClient.ClientId;
  } else {
    const [clientResult] = await connection.execute(
      `INSERT INTO clients
        (ClientName,ClientAddress,ClientPhoneNumber,ClientEmail,CreatedByUserId)
       VALUES
        ('Manager QA Client','Hostinger QA Address','+971500000001','qa-manager@sandypaws.qa',:accountsUserId)`,
      { accountsUserId },
    );
    clientId = (clientResult as mysql.ResultSetHeader).insertId;
  }

  let preBookingId: number;
  const [existingPreRows] = await connection.execute(
    `SELECT PreBookingId FROM prebookings
     WHERE ClientId=:clientId AND MovementDirection='Export'
     ORDER BY PreBookingId DESC LIMIT 1`,
    { clientId },
  );
  const existingPre = (existingPreRows as Array<{ PreBookingId: number }>)[0];
  if (existingPre) {
    preBookingId = existingPre.PreBookingId;
  } else {
    const [preResult] = await connection.execute(
      `INSERT INTO prebookings
        (ClientId,CreatedByUserId,NumberOfPets,MovementDirection,TravelMode,TravelPreferences)
       VALUES
        (:clientId,:accountsUserId,1,'Export','InCabin','Hostinger Manager QA staging booking')`,
      { clientId, accountsUserId },
    );
    preBookingId = (preResult as mysql.ResultSetHeader).insertId;
  }

  let postBookingId: number;
  const [existingPostRows] = await connection.execute(
    'SELECT PostBookingId FROM postbookings WHERE PreBookingId=:preBookingId LIMIT 1',
    { preBookingId },
  );
  const existingPost = (existingPostRows as Array<{ PostBookingId: number }>)[0];
  if (existingPost) {
    postBookingId = existingPost.PostBookingId;
  } else {
    const [postResult] = await connection.execute(
      `INSERT INTO postbookings
        (PreBookingId,WorkflowStatus,ApprovedByUserId,ApprovedAt)
       VALUES
        (:preBookingId,'AwaitingDownPayment',:accountsUserId,UTC_TIMESTAMP(3))`,
      { preBookingId, accountsUserId },
    );
    postBookingId = (postResult as mysql.ResultSetHeader).insertId;
  }

  await connection.execute(
    `UPDATE postbookings
     SET WorkflowStatus='AwaitingDownPayment',
         ApprovedByUserId=:accountsUserId,
         ApprovedAt=COALESCE(ApprovedAt,UTC_TIMESTAMP(3)),
         DownPaymentConfirmedByUserId=NULL,
         DownPaymentConfirmedAt=NULL
     WHERE PostBookingId=:postBookingId`,
    { accountsUserId, postBookingId },
  );

  await connection.execute(
    `INSERT INTO postbookingtasks
      (PostBookingId,TaskType,AssignedTeam,TaskStatus)
     SELECT :postBookingId,'Payment confirmation','Accounts','Queued'
     WHERE NOT EXISTS (
       SELECT 1 FROM postbookingtasks
       WHERE PostBookingId=:postBookingId
         AND TaskType='Payment confirmation'
         AND TaskStatus<> 'Completed'
     )`,
    { postBookingId },
  );

  await connection.commit();
  console.log(`QA database ready`);
  console.log(`Accounts: accounts@sandypaws.qa`);
  console.log(`Operations: operations@sandypaws.qa`);
  console.log(`Disabled: disabled@sandypaws.qa`);
  console.log(`booking_id=${postBookingId}`);
} catch (error) {
  await connection.rollback();
  throw error;
} finally {
  connection.release();
  await pool.end();
}
