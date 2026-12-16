import assert from 'node:assert/strict';
import test from 'node:test';
import { launchIsTerminal, meetOnly, refreshMeetingStatus, resolveMeeting, sendToMeeting } from '../lib/meet-launch.js';
import { isMeetingPage } from '../lib/runner.js';

const room = 'https://meet.google.com/abc-defg-hij';

test('Zoom and Teams links get the Google Meet only error', () => {
  for (const value of ['https://zoom.us/j/87150426398', 'https://us05web.zoom.us/j/87150426398?pwd=abc',
    'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0', 'https://teams.live.com/meet/9876543210123']) {
    assert.throws(() => resolveMeeting({ kind: 'link', value }, []), { message: meetOnly }, value);
  }
  assert.throws(() => resolveMeeting({ kind: 'link', value: 'https://example.test/j/1' }, []), /google meet link with a meeting code/i);
  assert.throws(() => resolveMeeting({ kind: 'open' }, [{ url: 'https://zoom.us/j/87150426398' }]), /Open a Google Meet tab or paste its link\. .*Site access.*paste the link/);
  // A Meet tab whose address Chrome hides (no site access) looks the same and gets the same advice.
  assert.throws(() => resolveMeeting({ kind: 'open' }, [{ title: 'Meet' }]), /allow this extension on meet\.google\.com/);
});

test('Preview treats Meet, Zoom and Teams meeting pages as meetings', () => {
  for (const url of [room, 'https://us05web.zoom.us/j/87150426398', 'https://app.zoom.us/wc/87150426398/join',
    'https://teams.microsoft.com/v2/', 'https://teams.live.com/meet/9876543210123']) assert.equal(isMeetingPage(url), true, url);
  for (const url of ['https://zoom.us/pricing', 'https://zoom.us.example.test/j/87150426398', 'http://teams.live.com/meet/1'])
    assert.equal(isMeetingPage(url), false, url);
});

test('validates and normalizes only Google Meet conference URLs', () => {
  assert.equal(resolveMeeting({ kind: 'link', value: ' HTTPS://MEET.GOOGLE.COM/ABC-DEFG-HIJ/?authuser=2#example ' }, []), room);
  assert.equal(resolveMeeting({ kind: 'link', value: 'https://meet.google.com:443/abc-defg-hij' }, []), room);
  for (const value of ['https://meet.google.com', 'https://meet.google.com/new', 'https://meet.google.com/lookup/abc-defg-hij',
    'https://meet.google.com:444/abc-defg-hij', 'https://meet.google.com./abc-defg-hij',
    'http://meet.google.com/abc-defg-hij', 'https://example.test/abc-defg-hij',
    'https://meet.google.com.example.test/abc-defg-hij', 'https://u:p@meet.google.com/abc-defg-hij',
    'https://@meet.google.com/abc-defg-hij', 'https://meet.google.com/foo/../abc-defg-hij']) {
    assert.throws(() => resolveMeeting({ kind: 'link', value }, []), /meeting code/i, value);
  }
  assert.equal(resolveMeeting({ kind: 'open' }, [{ url: room }, { url: room + '?authuser=2' }]), room);
  assert.throws(() => resolveMeeting({ kind: 'open' }, [{ url: room }, { url: 'https://meet.google.com/qwe-rtyu-iop' }]), /multiple/i);
  assert.throws(() => resolveMeeting({ kind: 'open' }, [{ url: room, pendingUrl: 'https://meet.google.com/qwe-rtyu-iop' }]), /open a google meet/i);
});

test('maps recording permission statuses', async () => {
  for (const [status, expected] of [['RecordingPermissionAllowed', 'admitted'], ['RecordingPermissionDenied', 'failed']]) {
    let record = { agentId: 'fixture-agent', link: room, botId: 'fixture-bot', status: 'sent' };
    await refreshMeetingStatus({ apiKey: 'unit-test-key', read: async () => record, write: async value => { record = value; },
      fetchImpl: () => Response.json({ status }) });
    assert.equal(record.status, expected, status);
  }
});

for (const status of ['Stopped', 'Kicked', 'Done', 'MediaProcessing', 'MediaExpired']) {
  test(`${status} is a completed join and releases the room for a new send`, async () => {
    let record;
    const api = { agentId: 'fixture-agent', apiKey: 'unit-test-key', link: room,
      read: async () => record, write: async value => { record = value; } };
    let creates = 0;
    const create = () => (creates++, Response.json({ bot_id: 'fixture-bot', status: 'Active' }, { status: 201 }));
    await sendToMeeting({ ...api, fetchImpl: create });
    const firstIntent = record.intent;
    await refreshMeetingStatus({ ...api, fetchImpl: () => Response.json({ status }) });
    assert.equal(record.status, 'ended');
    assert.equal(launchIsTerminal(record.status), true);
    await sendToMeeting({ ...api, confirmedIntent: firstIntent, fetchImpl: create });
    assert.equal(creates, 2, 'the second send reaches the API');
    assert.equal(record.status, 'sent');
    assert.notEqual(record.intent, firstIntent);
  });
}

test('a retry resends the stored request and refuses a changed meeting link', async () => {
  let record;
  const first = room;
  const api = { agentId: 'fixture-agent', apiKey: 'unit-test-key', read: async () => record, write: async value => { record = value; } };
  await sendToMeeting({ ...api, link: first, fetchImpl: () => { throw new Error('offline'); } });
  assert.equal(record.status, 'unknown');
  const sent = [];
  const create = (url, options) => {
    sent.push(JSON.parse(options.body).meeting_link);
    return Response.json({ bot_id: 'fixture-bot' }, { status: 201 });
  };
  await assert.rejects(sendToMeeting({ ...api, link: 'https://meet.google.com/qwe-rtyu-iop', retry: true,
    confirmedIntent: record.intent, fetchImpl: create }), /changed/);
  assert.deepEqual(sent, []);
  await sendToMeeting({ ...api, link: first, retry: true, confirmedIntent: record.intent, fetchImpl: create });
  assert.deepEqual(sent, [first]);
  assert.equal(record.status, 'sent');
});
