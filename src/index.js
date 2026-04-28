'use strict';

const auth = require('./auth');
const { ITerm2Client } = require('./client');
const {
  AuthenticationError,
  AutomationNotEnabledError,
  ITerm2Error,
  NotConnectedError,
  ProtocolError,
  TimeoutError,
  UnexpectedResponseError
} = require('./errors');
const proto = require('./proto');

function createClient(options) {
  return new ITerm2Client(options);
}

module.exports = {
  AuthenticationError,
  AutomationNotEnabledError,
  ITerm2Client,
  ITerm2Error,
  NotConnectedError,
  ProtocolError,
  TimeoutError,
  UnexpectedResponseError,
  auth,
  createClient,
  proto
};
