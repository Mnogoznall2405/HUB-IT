# IT-invent Web

Web application for IT equipment inventory management.

## Stack

- **Backend**: Python + FastAPI + SQLAlchemy + psycopg for production equipment catalogs
- **Internal App Data**: PostgreSQL (optional unified runtime for users/sessions/chat/settings)
- **Frontend**: React 18 + Vite + Material UI v5
- **Auth**: JWT tokens

## Project Structure

```
it-invent-web/
├── backend/              # FastAPI backend
│   ├── main.py         # Application entry point
│   ├── config.py        # Configuration
│   ├── database/        # SQL queries and connection
│   ├── models/          # Pydantic models
│   ├── api/v1/         # API endpoints
│   └── utils/          # Security, helpers
└── frontend/           # React frontend
    └── src/
        ├── api/          # API client
        ├── components/    # React components
        ├── contexts/      # Auth context
        └── pages/         # Page components
```

## Getting Started

### Prerequisites

- Python 3.10+
- Node.js 18+
- For equipment, use an isolated PostgreSQL database with the ITINVENT schemas and a protected equipment profile. Production uses `HUBIT_EQUIPMENT_BACKEND=postgresql` and `HUBIT_EQUIPMENT_DATABASE_URL` for `hubit_inventory`. An unconfigured checkout defaults to the legacy SQL Server adapter. See the [equipment setup](../scripts/itinvent_pilot/READINESS.md#подключение-оборудования-к-api).
- PostgreSQL 14+ for internal app-owned data migration (optional but recommended)

### Backend Setup

```bash
cd backend

# Create virtual environment
python -m venv venv
source venv/bin/activate  # Windows: venv\Scripts\activate

# Install dependencies with pinned constraints
python -m pip install -r requirements.txt -c constraints.txt

# Configure single env in project root
cd ..
cp .env.example .env
# Edit .env with your database credentials, then return:
cd WEB-itinvent/backend

# Run development server
python -m uvicorn main:app --reload --port 8000
```

Backend will be available at:
- http://localhost:8000
- API docs: http://localhost:8000/docs

### Internal PostgreSQL Migration

To enable unified internal storage for users/sessions/settings/chat and `/api/v1/json/*` runtime data, configure `APP_DATABASE_URL` in the root `.env`.

Production boundary: when `APP_ENV=production`, `WEB-itinvent` must use `APP_DATABASE_URL` for JSON and Mail runtime storage. The legacy SQLite JSON and Mail stores are supported only for development/test compatibility and are not used as production fallbacks.

To migrate current identity/settings data from the internal SQLite store:

```bash
python scripts/migrate_identity_sqlite_to_postgres.py --database-url postgresql+psycopg://user:pass@host:5432/itinvent
```

To apply schema migrations for the internal PostgreSQL database (run from `WEB-itinvent/`, not `backend/` — `script_location` in `alembic.ini` is relative to that directory):

The target URL is never read from `.env` (see `backend/alembic/env.py`); pass it through the protected `ALEMBIC_DATABASE_URL` environment variable instead of the command line:

```bash
cd WEB-itinvent
# ALEMBIC_DATABASE_URL must already be set in the operator's protected environment
python -m alembic -c backend/alembic.ini upgrade head
```

See the [release runbook](../scripts/pm2/README.md#миграции-бд-при-релизе) for the full procedure.

To migrate built-in chat data from a legacy SQLite database into PostgreSQL:

```bash
python scripts/migrate_chat_sqlite_to_postgres.py --source-db-path data/chat.sqlite3 --target-database-url postgresql+psycopg://user:pass@host:5432/itinvent
```

To migrate hub data from the internal SQLite database into PostgreSQL (the target URL comes from `APP_DATABASE_URL` in the protected environment). The script is a dry-run by default; `--execute` applies it, and a non-empty target is refused without `--overwrite`:

```bash
python scripts/migrate_hub_sqlite_to_postgres.py --source-db-path data/local_store.db
python scripts/migrate_hub_sqlite_to_postgres.py --source-db-path data/local_store.db --execute
```

To migrate network data from the internal SQLite database into PostgreSQL:

```bash
python scripts/migrate_network_sqlite_to_postgres.py --source-db-path data/local_store.db --target-database-url postgresql+psycopg://user:pass@host:5432/itinvent
```

The network, mail, MFU, reminders and env-audit migrators share one safety contract: dry-run by default
(`--execute` applies), a non-empty target needs `--overwrite`, an incomplete or empty source aborts, and
DELETE + INSERT run in one transaction that is rolled back on any failure.

To migrate transfer act reminders from the internal SQLite database into PostgreSQL:

```bash
python scripts/migrate_reminders_sqlite_to_postgres.py --source-db-path data/local_store.db --target-database-url postgresql+psycopg://user:pass@host:5432/itinvent
```

To migrate env settings audit history from the legacy SQLite audit file into PostgreSQL:

```bash
python scripts/migrate_env_audit_sqlite_to_postgres.py --source-db-path data/env_settings_audit.db --target-database-url postgresql+psycopg://user:pass@host:5432/itinvent
```

To migrate mail runtime metadata from the internal SQLite database into `APP_DATABASE_URL`, back up the current SQLite file and PostgreSQL database first, then run Alembic, dry-run the migration, execute it, and restart the backend:

```bash
cd WEB-itinvent
python -m alembic -c backend/alembic.ini upgrade head
python scripts/migrate_mail_sqlite_to_app_db.py --database-url postgresql+psycopg://user:pass@host:5432/itinvent --dry-run
python scripts/migrate_mail_sqlite_to_app_db.py --database-url postgresql+psycopg://user:pass@host:5432/itinvent --execute
pm2 restart itinvent-backend --update-env
curl http://127.0.0.1:8001/health
```

The mail migration copies only runtime metadata tables: mailbox settings, templates, favorites, draft context, restore hints, preferences, read-state/logs. Exchange remains the source for actual messages, and encrypted mailbox passwords are moved as ciphertext.

To migrate MFU runtime/page snapshot state from the internal SQLite database into PostgreSQL:

```bash
python scripts/migrate_mfu_sqlite_to_postgres.py --source-db-path data/local_store.db --target-database-url postgresql+psycopg://user:pass@host:5432/itinvent
```

To migrate VCS computers/config/info from the internal SQLite database into PostgreSQL:

```bash
python scripts/migrate_vcs_sqlite_to_postgres.py --source-db-path data/local_store.db --target-database-url postgresql+psycopg://user:pass@host:5432/itinvent
```

To migrate AD user branch override mappings from the internal SQLite database into PostgreSQL:

```bash
python scripts/migrate_ad_branch_overrides_sqlite_to_postgres.py --source-db-path data/local_store.db --target-database-url postgresql+psycopg://user:pass@host:5432/itinvent
```

To migrate inventory snapshot/change history from the internal SQLite database into PostgreSQL:

```bash
python scripts/migrate_inventory_sqlite_to_postgres.py --source-db-path data/local_store.unified.db --target-database-url postgresql+psycopg://user:pass@host:5432/itinvent
```

To migrate `/api/v1/json/*` runtime datasets from the internal SQLite database into PostgreSQL:

```bash
python scripts/migrate_json_store_sqlite_to_postgres.py --source-db-path data/local_store.unified.db --target-database-url postgresql+psycopg://user:pass@host:5432/itinvent
```

Run `alembic -c backend/alembic.ini upgrade head` and the JSON migration above before enabling `APP_ENV=production` on a host that previously used SQLite JSON runtime data.

For a full `WEB-itinvent` SQLite runtime cutover, keep `Scan Center` out of scope and configure `APP_DATABASE_URL` in the root `.env`. Chat may continue using `CHAT_DATABASE_URL`; it is already PostgreSQL-backed and does not block removal of SQLite from `WEB-itinvent` runtime.

### Frontend Setup

```bash
cd frontend

# Install dependencies
npm install

# Frontend now reads VITE_* variables from project root .env
# (C:\Project\Image_scan\.env)

# Run development server
npm run dev
```

Frontend will be available at:
- http://localhost:5173

## Default Users

| Username | Password | Role |
|----------|----------|------|
| admin    | admin    | Admin |
| user     | user123  | User  |

**Important**: Change default passwords in production!

## Features

- [x] Authentication (JWT)
- [x] Equipment search by serial number
- [x] Employee search
- [ ] Equipment transfer
- [ ] Work tracking (cartridges, batteries, cleaning)
- [ ] Full database view with pagination
- [ ] Export to Excel
- [ ] Database switching

## API Endpoints

### Authentication
- `POST /api/v1/auth/login` - Login
- `GET /api/v1/auth/me` - Get current user
- `POST /api/v1/auth/logout` - Logout

### Equipment
- `GET /api/v1/equipment/search/serial?q={query}` - Search by serial
- `GET /api/v1/equipment/search/employee?q={query}&page={page}` - Search by employee
- `GET /api/v1/equipment/{inv_no}` - Get by inventory number
- `GET /api/v1/equipment/database?page={page}` - Get all equipment
- `GET /api/v1/equipment/branches` - Get branches
- `GET /api/v1/equipment/locations/{branch_id}` - Get locations

## License

MIT
