import { query } from '../config/db.js';
import { ensureClientsTable } from '../models/clientModel.js';
import { ensureAccountingSchema } from '../models/accountingModel.js';
import { ensureSigningsTable } from '../models/signingModel.js';
import { ensureExpenseReportsTable } from '../models/expenseReportModel.js';

const migrateQuotesFromFinances = async () => {
  await query(`
    CREATE TABLE IF NOT EXISTS quotes (
      id SERIAL PRIMARY KEY,
      description TEXT NOT NULL,
      amount DECIMAL(15, 2) NOT NULL,
      type_transaction VARCHAR(20) NOT NULL DEFAULT 'revenu',
      date_transaction DATE DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      client_name VARCHAR(255),
      client_type VARCHAR(20) DEFAULT 'particulier',
      client_address TEXT,
      client_nif VARCHAR(20),
      client_stat VARCHAR(20),
      client_email VARCHAR(100),
      client_phone VARCHAR(20),
      due_date DATE,
      tax_rate DECIMAL(5, 2) DEFAULT 0,
      tax_amount DECIMAL(15, 2) DEFAULT 0,
      total_amount DECIMAL(15, 2) DEFAULT 0,
      quote_number VARCHAR(50) UNIQUE,
      quote_status VARCHAR(20) DEFAULT 'final',
      prestations_details TEXT,
      general_conditions TEXT,
      currency VARCHAR(3) DEFAULT 'MGA'
    )
  `);

  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS client_type VARCHAR(20) DEFAULT 'particulier'`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS client_nif VARCHAR(20)`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS client_stat VARCHAR(20)`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS quote_status VARCHAR(20) DEFAULT 'final'`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS quote_number VARCHAR(50) UNIQUE`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS prestations_details TEXT`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS general_conditions TEXT`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS currency VARCHAR(3) DEFAULT 'MGA'`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS category VARCHAR(100)`);

  await query(`
    INSERT INTO quotes (
      description, amount, type_transaction, date_transaction, created_at,
      client_name, client_type, client_address, client_nif, client_stat,
      client_email, client_phone, due_date, tax_rate, tax_amount, total_amount,
      quote_number, quote_status, prestations_details, general_conditions, currency
    )
    SELECT
      description, amount, type_transaction, date_transaction, created_at,
      client_name,
      CASE
        WHEN COALESCE(client_nif, '') <> '' OR COALESCE(client_stat, '') <> '' THEN 'entreprise'
        ELSE 'particulier'
      END,
      client_address, client_nif, client_stat,
      client_email, client_phone, due_date, tax_rate, tax_amount, total_amount,
      quote_number, quote_status, prestations_details, general_conditions, currency
    FROM finances
    WHERE is_quote = TRUE
      AND (
        quote_number IS NULL OR NOT EXISTS (
          SELECT 1 FROM quotes q WHERE q.quote_number = finances.quote_number
        )
      )
  `);

  await query(`DELETE FROM finances WHERE is_quote = TRUE`);
};

export const initDb = async () => {
  try {
    console.log('Initializing database...');
    
    await query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(255) UNIQUE,
        email VARCHAR(255),
        provider VARCHAR(50) DEFAULT 'local',
        casdoor_user_id VARCHAR(255) UNIQUE,
        display_name VARCHAR(255),
        avatar_url TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS email VARCHAR(255)
    `);

    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS provider VARCHAR(50) DEFAULT 'local'
    `);

    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS casdoor_user_id VARCHAR(255) UNIQUE
    `);

    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS display_name VARCHAR(255)
    `);

    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS avatar_url TEXT
    `);

    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS role VARCHAR(20) DEFAULT 'admin'
    `);

    await query(`
      UPDATE users SET role = 'admin' WHERE role IS NULL OR role = ''
    `);

    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS casdoor_roles TEXT
    `);

    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS given_names VARCHAR(255)
    `);

    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS family_name VARCHAR(255)
    `);

    await query(`
      ALTER TABLE users ALTER COLUMN password DROP NOT NULL
    `).catch(() => {});
    await query(`
      ALTER TABLE users DROP COLUMN IF EXISTS password
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS company_associates (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255),
        shares DECIMAL(15, 4) NOT NULL DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT 'active',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS associate_votes (
        id SERIAL PRIMARY KEY,
        associate_id INTEGER NOT NULL REFERENCES company_associates(id) ON DELETE CASCADE,
        voter_id INTEGER NOT NULL REFERENCES company_associates(id) ON DELETE CASCADE,
        decision VARCHAR(10) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (associate_id, voter_id)
      )
    `);

    await query(`
      DO $$ BEGIN
          CREATE TYPE priority_enum AS ENUM ('LOW', 'MEDIUM', 'HIGH');
      EXCEPTION
          WHEN duplicate_object THEN null;
      END $$;
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS todos (
          id SERIAL PRIMARY KEY,
          title VARCHAR(255) NOT NULL,
          description TEXT,
          status VARCHAR(50) NOT NULL,
          priority priority_enum NOT NULL DEFAULT 'MEDIUM',
          due_date DATE,
          client_name VARCHAR(255)
      )
    `);
    
    await query(`
      CREATE TABLE IF NOT EXISTS finances (
        id SERIAL PRIMARY KEY,
        description TEXT NOT NULL,
        amount DECIMAL(15, 2) NOT NULL,
        type_transaction VARCHAR(20) NOT NULL,
        date_transaction DATE DEFAULT CURRENT_TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        is_invoice BOOLEAN DEFAULT FALSE,
        invoice_number VARCHAR(50),
        client_name VARCHAR(255),
        client_address TEXT,
        client_nif VARCHAR(20),
        client_stat VARCHAR(20),
        client_email VARCHAR(100),
        client_phone VARCHAR(20),
        due_date DATE,
        tax_rate DECIMAL(5, 2) DEFAULT 0,
        tax_amount DECIMAL(15, 2) DEFAULT 0,
        total_amount DECIMAL(15, 2) DEFAULT 0,
        is_quote BOOLEAN DEFAULT FALSE,
        payment_method VARCHAR(20),
        justificatif JSONB,
        quote_number VARCHAR(50),
        quote_status VARCHAR(20) DEFAULT 'final',
        prestations_details TEXT,
        general_conditions TEXT,
        currency VARCHAR(3) DEFAULT 'MGA'
      )
    `);

    await query(`
      ALTER TABLE finances
      ADD COLUMN IF NOT EXISTS quote_status VARCHAR(20) DEFAULT 'final'
    `);

    await query(`
      ALTER TABLE finances
      ADD COLUMN IF NOT EXISTS category VARCHAR(100)
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS employees (
        id SERIAL PRIMARY KEY,
        full_name VARCHAR(100) NOT NULL,
        email VARCHAR(100),
        phone VARCHAR(20),
        address TEXT,
        cin_number VARCHAR(20),
        cnaps_number VARCHAR(20),
        ostie_number VARCHAR(20),
        contract_type VARCHAR(10) DEFAULT 'CDI',
        is_social_subject BOOLEAN DEFAULT TRUE,
        children_count INTEGER DEFAULT 0,
        base_salary DECIMAL(15, 2) NOT NULL,
        job_title VARCHAR(100),
        hire_date DATE,
        end_date DATE,
        status VARCHAR(20) DEFAULT 'ACTIVE',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS freelancers (
        id SERIAL PRIMARY KEY,
        full_name VARCHAR(100) NOT NULL,
        email VARCHAR(100),
        phone VARCHAR(20),
        nif VARCHAR(20),
        stat VARCHAR(20),
        daily_rate DECIMAL(15, 2),
        status VARCHAR(20) DEFAULT 'ACTIVE',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS hr_transactions (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE,
        type VARCHAR(20) NOT NULL,
        amount DECIMAL(15, 2) NOT NULL,
        date_transaction DATE DEFAULT CURRENT_TIMESTAMP,
        description TEXT,
        is_processed BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS payrolls (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER REFERENCES employees(id) ON DELETE CASCADE,
        month INTEGER NOT NULL,
        year INTEGER NOT NULL,
        base_salary DECIMAL(15, 2) NOT NULL,
        primes_total DECIMAL(15, 2) DEFAULT 0,
        cnaps_worker DECIMAL(15, 2) DEFAULT 0,
        cnaps_employer DECIMAL(15, 2) DEFAULT 0,
        ostie_worker DECIMAL(15, 2) DEFAULT 0,
        ostie_employer DECIMAL(15, 2) DEFAULT 0,
        irsa DECIMAL(15, 2) DEFAULT 0,
        advances_deduction DECIMAL(15, 2) DEFAULT 0,
        fmfp DECIMAL(15, 2) DEFAULT 0,
        net_to_pay DECIMAL(15, 2) NOT NULL,
        total_employer_cost DECIMAL(15, 2) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(employee_id, month, year)
      )
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS settings (
        id SERIAL PRIMARY KEY,
        company_name VARCHAR(255),
        company_address TEXT,
        company_nif VARCHAR(20),
        company_stat VARCHAR(20),
        company_rcs VARCHAR(100),
        company_email VARCHAR(100),
        company_phone VARCHAR(20),
        tax_rate DECIMAL(5, 2) DEFAULT 20.00,
        company_legal_form VARCHAR(50),
        company_capital VARCHAR(100),
        company_share_count INTEGER,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await query(`
      ALTER TABLE settings
      ADD COLUMN IF NOT EXISTS company_rcs VARCHAR(100)
    `);
    await query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS company_legal_form VARCHAR(50)`);
    await query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS company_capital VARCHAR(100)`);
    await query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS company_share_count INTEGER`);
    await query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS yopack_api_key VARCHAR(128)`);
    await query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS yopack_api_key_created_at TIMESTAMPTZ`);
    await query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS yopack_api_key_required BOOLEAN DEFAULT FALSE`);

    // Aucune ligne `settings` n'est créée au démarrage : les paramètres société
    // sont créés par l'utilisateur lors du premier enregistrement. La table est
    // limitée à une seule ligne par l'index unique `settings_singleton_one_row`.

    await query(`
      CREATE TABLE IF NOT EXISTS shares (
        id SERIAL PRIMARY KEY,
        company_name VARCHAR(255) NOT NULL,
        ticker VARCHAR(50),
        quantity DECIMAL(15, 4) NOT NULL DEFAULT 0,
        buy_price DECIMAL(15, 2) NOT NULL DEFAULT 0,
        current_price DECIMAL(15, 2) NOT NULL DEFAULT 0,
        buy_date DATE DEFAULT CURRENT_TIMESTAMP,
        notes TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await migrateQuotesFromFinances();
    await ensureClientsTable();
    await ensureAccountingSchema();
    await ensureSigningsTable();
    await ensureExpenseReportsTable();
  } catch (error) {
    console.error('Error initializing database:', error);
  }
};
