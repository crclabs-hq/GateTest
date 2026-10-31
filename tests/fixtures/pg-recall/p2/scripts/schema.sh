#!/bin/bash
pg_dump --schema-only -U backup mydb > schema.sql
