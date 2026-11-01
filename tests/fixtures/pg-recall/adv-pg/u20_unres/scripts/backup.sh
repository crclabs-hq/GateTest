#!/bin/bash
pg_dump -U "$BACKUP_USER" mydb > /b/x.sql
