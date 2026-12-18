# Migration tests

`initial.test.ts` builds a database from `packages/state-store/migrations/0001_initial.sql`, checks the 12 tables, `user_version`, `integrity_check`, and `foreign_key_check`, then checks the negative constraints.

The failure-injection case takes a `VACUUM INTO` backup, aborts the upgrade, and checks that the restored file matches that backup.
