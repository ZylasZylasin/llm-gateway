'use strict';

const crypto = require('crypto');
const { requestJson } = require('./http');

/**
 * 腾讯云 API 3.0 TC3-HMAC-SHA256 签名（纯 Node 内置模块实现，零依赖）
 * 参考：https://cloud.tencent.com/document/api/213/30654
 */

function sha256hex(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function sha256buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function hmac(key, msg, enc) {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest(enc || undefined);
}

/**
 * @param {object} p
 * @param {string} p.secretId
 * @param {string} p.secretKey
 * @param {string} p.service  如 tokenhub / billing
 * @param {string} p.version  如 2026-03-22 / 2018-07-09
 * @param {string} p.region   如 ap-guangzhou
 * @param {string} p.action   如 DescribeUsageRankList
 * @param {object} p.payload  业务参数
 * @param {string} [p.endpointHost] 覆盖域名，默认 <service>.tencentcloudapi.com
 */
function callApi(p) {
  const {
    secretId,
    secretKey,
    service,
    version,
    region = '',
    action,
    payload = {},
    endpointHost,
    timeout = 15000,
  } = p;

  const host = endpointHost || service + '.tencentcloudapi.com';
  const url = 'https://' + host + '/';

  const now = Math.floor(Date.now() / 1000);
  const date = new Date(now * 1000).toISOString().slice(0, 10);

  // payload 里带上 Region（部分接口要求）
  const bodyObj = Object.assign({}, payload);
  if (region && bodyObj.Region === undefined) bodyObj.Region = region;
  const bodyStr = JSON.stringify(bodyObj);

  const contentType = 'application/json; charset=utf-8';
  const canonicalHeaders =
    'content-type:' + contentType + '\n' +
    'host:' + host + '\n' +
    'x-tc-action:' + action.toLowerCase() + '\n';
  const signedHeaders = 'content-type;host;x-tc-action';

  const canonicalRequest = [
    'POST',
    '/',
    '',
    canonicalHeaders,
    signedHeaders,
    sha256buf(Buffer.from(bodyStr, 'utf8')),
  ].join('\n');

  const credentialScope = date + '/' + service + '/tc3_request';
  const stringToSign = [
    'TC3-HMAC-SHA256',
    String(now),
    credentialScope,
    sha256hex(canonicalRequest),
  ].join('\n');

  const secretDate = hmac(Buffer.from('TC3' + secretKey, 'utf8'), date);
  const secretService = hmac(secretDate, service);
  const secretSigning = hmac(secretService, 'tc3_request');
  const signature = crypto.createHmac('sha256', secretSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization =
    'TC3-HMAC-SHA256 ' +
    'Credential=' + secretId + '/' + credentialScope + ', ' +
    'SignedHeaders=' + signedHeaders + ', ' +
    'Signature=' + signature;

  const headers = {
    'content-type': contentType,
    host: host,
    'x-tc-action': action,
    'x-tc-version': version,
    'x-tc-timestamp': String(now),
    authorization: authorization,
  };
  if (region) headers['x-tc-region'] = region;

  return requestJson(url, {
    method: 'POST',
    headers,
    body: bodyStr,
    timeout,
  }).then((res) => {
    const body = res.data || {};
    if (body.Response && body.Response.Error) {
      const err = body.Response.Error;
      const msg = err.Message || err.Code || '未知错误';
      throw new Error(err.Code + ': ' + msg);
    }
    if (!res.ok && !body.Response) {
      throw new Error('HTTP ' + res.status + ' ' + (res.text || '').slice(0, 200));
    }
    return { response: body.Response || {}, latencyMs: res.latencyMs, raw: res.data };
  });
}

module.exports = { callApi };
