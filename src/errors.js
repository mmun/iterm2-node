'use strict';

class ITerm2Error extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = this.constructor.name;
    if (options.cause) {
      this.cause = options.cause;
    }
  }
}

class NotConnectedError extends ITerm2Error {}
class ProtocolError extends ITerm2Error {}
class TimeoutError extends ITerm2Error {}
class AuthenticationError extends ITerm2Error {}
class AutomationNotEnabledError extends ITerm2Error {}
class UnexpectedResponseError extends ProtocolError {}

module.exports = {
  AuthenticationError,
  AutomationNotEnabledError,
  ITerm2Error,
  NotConnectedError,
  ProtocolError,
  TimeoutError,
  UnexpectedResponseError
};
