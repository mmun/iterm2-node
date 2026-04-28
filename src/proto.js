'use strict';

const path = require('node:path');
const protobuf = require('protobufjs');

const protoPath = path.join(__dirname, '..', 'proto', 'api.proto');
const root = protobuf.loadSync(protoPath);

const ClientOriginatedMessage = root.lookupType('iterm2.ClientOriginatedMessage');
const ServerOriginatedMessage = root.lookupType('iterm2.ServerOriginatedMessage');

function toPlain(message) {
  return message.$type.toObject(message, {
    bytes: Buffer,
    defaults: false,
    enums: String,
    longs: Number,
    oneofs: true
  });
}

function encodeClientMessage(payload) {
  const err = ClientOriginatedMessage.verify(payload);
  if (err) {
    throw new Error(`invalid ClientOriginatedMessage: ${err}`);
  }
  return ClientOriginatedMessage.encode(ClientOriginatedMessage.create(payload)).finish();
}

function decodeServerMessage(buffer) {
  return toPlain(ServerOriginatedMessage.decode(buffer));
}

function decodeClientMessage(buffer) {
  return toPlain(ClientOriginatedMessage.decode(buffer));
}

module.exports = {
  ClientOriginatedMessage,
  ServerOriginatedMessage,
  decodeClientMessage,
  decodeServerMessage,
  encodeClientMessage,
  protoPath,
  root,
  toPlain
};
