const { describe, it } = require('node:test');
const { defineGrowthTests } = require('./helpers/long-line-linear');

// Split from module-long-line-linear.test.js (per-file timeout): the passwords module on every shape.
defineGrowthTests(describe, it, 'engine modules read a 900 KB single-line file in linear time', ['securityPasswords']);
