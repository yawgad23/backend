'use strict';
// Run only with Firebase Local Emulator Suite; never production records.
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const deps = process.env.RULE_TEST_TOOLS_DIR ? createRequire(path.join(process.env.RULE_TEST_TOOLS_DIR, 'package.json')) : require;
const { initializeTestEnvironment, assertSucceeds, assertFails } = deps('@firebase/rules-unit-testing');
const { doc, setDoc, updateDoc, deleteDoc, getDoc, setLogLevel } = deps('firebase/firestore');
setLogLevel('silent');
const hostPort = process.env.FIRESTORE_EMULATOR_HOST;
if (!hostPort || !/^(127\.0\.0\.1|localhost):[0-9]+$/.test(hostPort)) throw new Error('LOCAL_FIRESTORE_EMULATOR_REQUIRED');
const [host, port] = hostPort.split(':');
const PROJECT = 'demo-hy3n-photo-rules';
const OWNER = 'test-rider-1';
const UUID = '11111111-2222-4333-8444-555555555555';
const TOKEN = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const ISO = '2026-12-14T10:44:00.000Z';
const base = 'https://firebasestorage.googleapis.com/v0/b/hy3n26.firebasestorage.app/o/';
const url = (filename, uid = OWNER) => base + 'rider_profiles%2F' + uid + '%2F' + filename + '?alt=media&token=' + TOKEN;
const good = url('profile-' + UUID + '.jpg');
let total = 0;
const results = [];
async function runRules(label, source, full) {
  const env = await initializeTestEnvironment({ projectId: PROJECT, firestore: { host, port: Number(port), rules: source } });
  await env.clearFirestore();
  const fixture = { user_id: OWNER, full_name: 'Synthetic Rider', phone: '+233200000001', email: 'synthetic@example.invalid', wallet_balance: 17, loyalty_points: 20, total_rides: 2, rating: 4.5, updated_date: '2026-12-01T00:00:00.000Z', profile_picture: url('profile.jpg') };
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), 'rider_profiles', OWNER), fixture);
    await setDoc(doc(context.firestore(), 'rider_profiles', 'legacy-profile-document'), fixture);
    const noPhoto = { ...fixture }; delete noPhoto.profile_picture;
    await setDoc(doc(context.firestore(), 'rider_profiles', 'no-photo-profile'), noPhoto);
    await setDoc(doc(context.firestore(), 'rider_profiles', 'other-profile'), { ...fixture, user_id: 'other-rider' });
    await setDoc(doc(context.firestore(), 'rider_profiles', 'unsafe-uid-profile'), { ...fixture, user_id: 'unsafe.uid' });
  });
  const own = env.authenticatedContext(OWNER, { email: 'synthetic@example.invalid' }).firestore();
  const other = env.authenticatedContext('other-rider', { email: 'other@example.invalid' }).firestore();
  const anonymous = env.unauthenticatedContext().firestore();
  const ownerDoc = doc(own, 'rider_profiles', OWNER);
  async function check(name, allowed, operation) {
    await (allowed ? assertSucceeds(operation()) : assertFails(operation()));
    results.push({ rules: label, name, expected: allowed ? 'ALLOW' : 'DENY', passed: true });
    total++;
  }
  await check('legacy fixed JPEG remains accepted', true, () => updateDoc(ownerDoc, { profile_picture: url('profile.jpg'), updated_date: ISO }));
  for (const extension of ['jpg', 'png', 'webp', 'heic', 'heif']) await check('current UUID ' + extension + (full ? ' accepted' : ' reproduces denial'), full, () => updateDoc(ownerDoc, { profile_picture: url('profile-' + UUID + '.' + extension), updated_date: ISO }));
  if (full) {
    await check('legacy Firestore document ID with owned UID accepted', true, () => updateDoc(doc(own, 'rider_profiles', 'legacy-profile-document'), { profile_picture: good, updated_date: ISO }));
    await check('first photo added to existing profile accepted', true, () => updateDoc(doc(own, 'rider_profiles', 'no-photo-profile'), { profile_picture: good, updated_date: ISO }));
    await check('own existing profile readable', true, () => getDoc(ownerDoc));
    await check('nonowner photo write denied', false, () => updateDoc(doc(other, 'rider_profiles', OWNER), { profile_picture: good, updated_date: ISO }));
    await check('unauthenticated photo write denied', false, () => updateDoc(doc(anonymous, 'rider_profiles', OWNER), { profile_picture: good, updated_date: ISO }));
    await check('other owned profile denied', false, () => updateDoc(doc(own, 'rider_profiles', 'other-profile'), { profile_picture: good, updated_date: ISO }));
    await check('unsafe UID fails closed', false, () => updateDoc(doc(env.authenticatedContext('unsafe.uid', { email: 'unsafe@example.invalid' }).firestore(), 'rider_profiles', 'unsafe-uid-profile'), { profile_picture: url('profile-' + UUID + '.jpg', 'unsafe.uid'), updated_date: ISO }));
    const wrongUrls = {
      'another Rider folder': url('profile-' + UUID + '.jpg', 'other-rider'),
      'another bucket': good.replace('hy3n26.firebasestorage.app', 'other.firebasestorage.app'),
      'lookalike host': good.replace('firebasestorage.googleapis.com', 'firebasestorageXgoogleapisXcom'),
      'HTTP URL': good.replace('https://', 'http://'),
      'unlisted Storage folder': good.replace('rider_profiles%2F', 'drivers%2F'),
      'non-UUID filename': url('profile-random.jpg'),
      'unsupported extension': url('profile-' + UUID + '.svg'),
      'nested object path': url('nested%2Fprofile-' + UUID + '.jpg'),
      'extra path suffix': good.replace('.jpg?', '.jpg%2Fextra?'),
      'missing token': good.replace('&token=' + TOKEN, ''),
      'malformed token': good.replace(TOKEN, 'invalid'),
      'additional query parameter': good + '&other=1',
      'oversized URL': good + 'a'.repeat(600),
      'non-string URL': 123,
      'empty URL': '',
    };
    for (const [name, picture] of Object.entries(wrongUrls)) await check(name + ' denied', false, () => updateDoc(ownerDoc, { profile_picture: picture, updated_date: ISO }));
    const forbidden = { user_id: 'other-rider', full_name: 'Changed', email: 'changed@example.invalid', phone: '+233200000002', wallet_balance: 999, loyalty_points: 999, loyalty_tier: 'gold', rating: 5, total_rides: 99, referral_code: 'CHANGED', saved_places: [], is_admin: true, approval_status: 'approved' };
    for (const [key, value] of Object.entries(forbidden)) await check('photo mixed with ' + key + ' denied', false, () => updateDoc(ownerDoc, { profile_picture: good, updated_date: ISO, [key]: value }));
    for (const timestamp of [123, 'invalid', '2026-13-14T10:44:00.000Z', '2026-12-14', null]) await check('invalid display timestamp ' + JSON.stringify(timestamp) + ' denied', false, () => updateDoc(ownerDoc, { profile_picture: good, updated_date: timestamp }));
    await check('profile creation remains server-owned', false, () => setDoc(doc(own, 'rider_profiles', 'new-profile'), { ...fixture, profile_picture: good }));
    await check('profile deletion remains server-owned', false, () => deleteDoc(ownerDoc));
    await check('wallet write remains denied', false, () => setDoc(doc(own, 'wallets', OWNER), { balance: 999 }));
    await check('ride creation remains denied', false, () => setDoc(doc(own, 'rides', 'synthetic-ride'), { rider_id: OWNER, fare: 0 }));
    await check('Driver profile write remains denied', false, () => setDoc(doc(own, 'driver_profiles', OWNER), { user_id: OWNER, approved: true }));
    const administrator = env.authenticatedContext('synthetic-admin', { email: 'yawgad23@gmail.com' }).firestore();
    await check('existing administrator update preserved', true, () => updateDoc(doc(administrator, 'rider_profiles', OWNER), { full_name: 'Administrator edit' }));
  }
  await env.cleanup();
  console.log(label + ': passed ' + results.filter(x => x.rules === label).length + ' rule checks.');
}
async function main() {
  const evidence = process.env.PHOTO_RULE_EVIDENCE_DIR;
  if (!evidence) throw new Error('PHOTO_RULE_EVIDENCE_DIR_REQUIRED');
  await runRules('deployed baseline', fs.readFileSync(path.join(evidence, 'deployed-firestore-0.rules'), 'utf8'), false);
  await runRules('minimal deployment candidate', fs.readFileSync(path.join(evidence, 'candidate-firestore.rules'), 'utf8'), true);
  await runRules('GitHub source candidate', fs.readFileSync(path.resolve(__dirname, '../firestore.rules'), 'utf8'), true);
  assert(results.every(x => x.passed));
  const report = { completedAtUtc: new Date().toISOString(), emulatorProject: PROJECT, productionDataUsed: false, productionDataWritten: false, productionRulesChanged: false, totalPassed: total, baselineReproduced: true, allPassed: true, results };
  fs.writeFileSync(path.join(evidence, 'photo-rule-emulator-results.json'), JSON.stringify(report, null, 2) + '\n');
  console.log('PASS: ' + total + ' checks; current UUID-photo denial reproduced and repaired without loosening protected fields.');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
