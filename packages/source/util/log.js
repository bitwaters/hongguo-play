'use strict';
// Source errors can contain signed URLs. Report only mapped API errors.
function info(){}
function warn(){}
function error(){}
function env(name, def = null) {
  const v = process.env[name];
  if (v === undefined || v === null) return def;
  const t = String(v).trim();
  return t === '' ? def : t;
}

function envInt(name, def = 0) {
  const v = env(name, null);
  if (v === null) return def;
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? def : n;
}

module.exports = { env, envInt, info, warn, error };
