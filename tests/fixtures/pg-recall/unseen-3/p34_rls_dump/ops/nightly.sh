#!/bin/bash
pg_dump -U backup_ro appdb > /backups/appdb.sql
echo done
