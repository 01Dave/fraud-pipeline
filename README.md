# Fraud Monitoring Pipeline

Scores payments and opens cases for suspicious ones. All data is simulated.

**Built so far: phase 1** (rule engine, signed ingest API, queue, scoring worker, cases, attack demo) and **phase 2 steps 1 and 2** (sign-in, roles, audit log, case list, take and decide).
Not yet built: passing, reopening and escalating cases, rule versions and approval, web console, load and crash tests.
Speed and catch rates have not been measured.

## Needs

Node 22, PostgreSQL 16, Redis (WSL on Windows is fine) and RabbitMQ. No Docker required.

## Run (Git Bash)

Create the database owner once, as a PostgreSQL superuser:

```bash
psql -U postgres -c "create user fraud password 'fraud' createrole;"
psql -U postgres -c "create database fraud owner fraud;"
```

Then:

```bash
npm install
npm run migrate
npm run ingest   # terminal 1
npm run worker   # terminal 2
npm run demo     # terminal 3
npm run console   # sign-in API on port 3001
NEW_PASSWORD='at-least-12-chars' npm run create-user -- you@example.com supervisor
npm test
```

The passwords in `db/schema.sql` and the demo bank key are for local development only.
