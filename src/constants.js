// Environment variable names read by src/config.js. Named constants are used
// at the config.js call sites; ENV_VARIABLES lists them all so the config
// tests can strip exactly these names from the child env before spawning
// (single source of truth for config.js and its tests).
export const POLL_REQUEST = 'POLL_REQUEST';
export const POLL_WAIT_TIME = 'POLL_WAIT_TIME';
export const AMQP_URL = 'AMQP_URL';
export const MONGO_URI = 'MONGO_URI';
export const RECORD_TYPE = 'RECORD_TYPE';
export const SRU_URL = 'SRU_URL';
export const FAIL_BULK_ON_ERROR = 'FAIL_BULK_ON_ERROR';
export const KEEP_SPLITTER_REPORT = 'KEEP_SPLITTER_REPORT';
export const VALIDATOR_MATCH_PACKAGES = 'VALIDATOR_MATCH_PACKAGES';
export const STOP_WHEN_FOUND = 'STOP_WHEN_FOUND';
export const ACCEPT_ZERO_WITH_MAX_CANDIDATES = 'ACCEPT_ZERO_WITH_MAX_CANDIDATES';
export const LOG_NO_MATCHES = 'LOG_NO_MATCHES';
export const LOG_INPUT_RECORD = 'LOG_INPUT_RECORD';
export const LOG_RESULT_RECORD = 'LOG_RESULT_RECORD';
export const MATCH_FAILURES_AS_NEW = 'MATCH_FAILURES_AS_NEW';
export const ISSN_POSITIVE_WEIGHT = 'ISSN_POSITIVE_WEIGHT';
export const MATCHING_TRESHOLD = 'MATCHING_TRESHOLD';
export const MAX_MATCHES = 'MAX_MATCHES';
export const MAX_CANDIDATES = 'MAX_CANDIDATES';

export const ENV_VARIABLES = [
  POLL_REQUEST,
  POLL_WAIT_TIME,
  AMQP_URL,
  MONGO_URI,
  RECORD_TYPE,
  SRU_URL,
  FAIL_BULK_ON_ERROR,
  KEEP_SPLITTER_REPORT,
  VALIDATOR_MATCH_PACKAGES,
  STOP_WHEN_FOUND,
  ACCEPT_ZERO_WITH_MAX_CANDIDATES,
  LOG_NO_MATCHES,
  LOG_INPUT_RECORD,
  LOG_RESULT_RECORD,
  MATCH_FAILURES_AS_NEW,
  ISSN_POSITIVE_WEIGHT,
  MATCHING_TRESHOLD,
  MAX_MATCHES,
  MAX_CANDIDATES
];
