#!/bin/bash
pg_dump "$BACKUP_DATABASE_URL" > /b/x.sql
