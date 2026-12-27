/** Preloaded into a child process: its clock is a month ahead. */
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
const now = Date.now;
Date.now = () => now() + MONTH_MS;

export {};
