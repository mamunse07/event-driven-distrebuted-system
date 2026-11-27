import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createErrorHandler } from '../src/http/problem-details.js';

// Part 32 fix: an unreachable PostgreSQL is a dependency outage (503 + Retry-After), not a bug (500)
const appThrowing = (err) => express().get('/x', (req, res, next) => next(err)).use(createErrorHandler({ knownErrors: [] }));

describe('Part 32 error handler: database unavailable → 503', () => {
  it.each([
    ['connection refused', Object.assign(new Error('connect ECONNREFUSED 10.43.0.1:5432'), { code: 'ECONNREFUSED' })],
    ['server shutting down (57P01)', Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' })],
    ['pool connect timeout', new Error('timeout exceeded when trying to connect')],
    ['connection terminated', new Error('Connection terminated unexpectedly')],
  ])('%s → 503 DATABASE_UNAVAILABLE with Retry-After', async (_, err) => {
    const res = await request(appThrowing(err)).get('/x');
    expect(res.status).toBe(503);
    expect(res.body.title).toBe('DATABASE_UNAVAILABLE');
    expect(res.headers['retry-after']).toBe('2');
  });
  it('a real bug (unique violation, TypeError) stays 500', async () => {
    expect((await request(appThrowing(Object.assign(new Error('duplicate key'), { code: '23505' }))).get('/x')).status).toBe(500);
    expect((await request(appThrowing(new TypeError('x is undefined'))).get('/x')).status).toBe(500);
  });
});
