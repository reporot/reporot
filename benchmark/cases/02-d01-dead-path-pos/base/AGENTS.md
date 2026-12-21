# Agent Architecture Guide

## Authentication Middleware

All protected HTTP handlers must delegate bearer token checks to `src/auth/legacyGuard.ts` before accessing tenant records.
