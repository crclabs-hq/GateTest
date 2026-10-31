#!/bin/bash
if ! pg_dump -U backup_ro appdb > /backups/appdb.sql; then
  echo "backup failed" >&2; exit 1
fi
