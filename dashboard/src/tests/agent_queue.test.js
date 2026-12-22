const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')

const source = fs.readFileSync(path.join(__dirname, '../t5gweb/static/js/agent.js'), 'utf8')
// Must match ACTIVE_ANALYSIS_KEY in agent.js.
const STORAGE_KEY = 'activeAnalysis'
const TWO_HOURS_MS = 2 * 60 * 60 * 1000

function setup () {
  const requests = []
  const timers = []
  const texts = {}
  const storage = {}
  const element = {
    ready: function () {},
    addClass: function () { return this },
    removeClass: function () { return this },
    val: function () { return this }
  }
  function $ (selector) {
    return Object.assign({}, element, {
      text: function (value) { texts[selector] = value; return this }
    })
  }
  $.ajax = function (options) { requests.push(options) }
  const context = vm.createContext({
    $,
    document: {},
    sessionStorage: {
      setItem: function (key, value) { storage[key] = String(value) },
      getItem: function (key) {
        return Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : null
      },
      removeItem: function (key) { delete storage[key] }
    },
    setTimeout: function (callback, delay) { timers.push({ callback, delay }) }
  })
  vm.runInContext(source, context)
  vm.runInContext("currentCaseNumber = '01234567'", context)
  return { context, requests, timers, texts, storage }
}

function last (requests) {
  return requests[requests.length - 1]
}

// Starts a poll loop for taskId on the current test case.
function startPolling (context, taskId, caseNumber) {
  context.pollStatus({ task_id: taskId, case_number: caseNumber || '01234567' })
}

function storeAnalysis (storage, taskId, caseNumber, startedAt) {
  storage[STORAGE_KEY] = JSON.stringify({ task_id: taskId, case_number: caseNumber, started_at: startedAt })
}

// Submits the current case and accepts it as taskId, without queue metadata.
function submitAccepted (context, requests, taskId) {
  context.triggerAnalysis(false)
  last(requests).success({ task_id: taskId, queue_position: null, queue_length: null })
}

function posts (requests) {
  return requests.filter(function (r) { return r.method === 'POST' })
}

test('ordinal handles endings and the teen exceptions', function () {
  const { context } = setup()
  const expected = ['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '101st', '111th', '112th', '113th']
  for (const value of expected) {
    assert.equal(context.ordinal(parseInt(value, 10)), value)
  }
})

test('submission displays the supplied queue position', function () {
  const { context, requests, texts } = setup()
  context.triggerAnalysis(false)
  requests[0].success({ task_id: 'task-1', queue_position: 2, queue_length: 4 })
  assert.equal(texts['#analysis-status-text'], 'You are 2nd of 4 in the analysis queue')
})

test('submission without queue metadata retains the original message', function () {
  const { context, requests, texts } = setup()
  context.triggerAnalysis(false)
  requests[0].success({ task_id: 'task-1', queue_position: null, queue_length: null })
  assert.equal(texts['#analysis-status-text'], 'Task queued. Polling for completion...')
})

test('a backend duplicate says the analysis is already in progress', function () {
  const { context, requests, texts } = setup()
  context.triggerAnalysis(false)
  requests[0].success({ task_id: 'task-1', duplicate: true })
  assert.equal(texts['#analysis-status-text'], 'Analysis already in progress...')
  assert.equal(requests[1].url, '/api/ai/status/task-1')
})

test('pending polls show live positions and keep the three-second cadence', function () {
  const { context, requests, timers, texts } = setup()
  startPolling(context, 'task-1')
  requests[0].success({ state: 'PENDING' })
  // No generic placeholder before the position reply: writing both flickers.
  assert.equal(texts['#analysis-status-text'], undefined)
  assert.equal(requests[1].url, '/api/ai/queue/position/01234567')
  assert.equal(requests[1].method, 'GET')
  requests[1].success({ state: 'queued', position: 21, queue_length: 23 })
  assert.equal(texts['#analysis-status-text'], 'You are 21st of 23 in the analysis queue')
  assert.equal(timers[0].delay, 3000)
})

test('a task already held by the worker shows it is next in line', function () {
  const { context, requests, texts } = setup()
  startPolling(context, 'task-1')
  requests[0].success({ state: 'PENDING' })
  requests[1].success({ state: 'not_found', position: null, queue_length: 1 })
  assert.equal(texts['#analysis-status-text'], 'Next in line: waiting for the current analysis to finish')
})

test('a queued reply without a position falls back to the generic pending message', function () {
  const { context, requests, texts } = setup()
  startPolling(context, 'task-1')
  requests[0].success({ state: 'PENDING' })
  requests[1].success({ state: 'queued', position: null, queue_length: 2 })
  assert.equal(texts['#analysis-status-text'], 'Queued, waiting for worker...')
})

test('queue request failures fall back to the generic pending message', function () {
  const { context, requests, timers, texts } = setup()
  startPolling(context, 'task-1')
  requests[0].success({ state: 'PENDING' })
  requests[1].error()
  assert.equal(texts['#analysis-status-text'], 'Queued, waiting for worker...')
  assert.equal(vm.runInContext('pollErrorCount', context), 0)
  assert.equal(timers[0].delay, 3000)
})

test('a delayed queue response cannot overwrite STARTED', function () {
  const { context, requests, timers, texts } = setup()
  startPolling(context, 'task-1')
  requests[0].success({ state: 'PENDING' })
  const positionRequest = requests[1]
  timers[0].callback()
  requests[2].success({ state: 'STARTED' })
  positionRequest.success({ state: 'queued', position: 1, queue_length: 3 })
  assert.equal(texts['#analysis-status-text'], 'Running AI analysis...')
  assert.equal(requests.length, 3)
})

test('a delayed queue response cannot overwrite a status retry message', function () {
  const { context, requests, timers, texts } = setup()
  startPolling(context, 'task-1')
  requests[0].success({ state: 'PENDING' })
  timers[0].callback()
  requests[2].error()
  requests[1].success({ state: 'queued', position: 1, queue_length: 3 })
  assert.equal(texts['#analysis-status-text'], 'Connection issue, retrying... (1/5)')
  assert.equal(timers[1].delay, 5000)
})

test('a poll retried after a connection error keeps the case number', function () {
  const { context, requests, timers, texts } = setup()
  startPolling(context, 'task-1')
  requests[0].error()
  assert.equal(timers[0].delay, 5000)
  timers[0].callback()
  assert.equal(requests[1].url, '/api/ai/status/task-1')
  requests[1].success({ state: 'PENDING' })
  assert.equal(requests[2].url, '/api/ai/queue/position/01234567')
  requests[2].success({ state: 'queued', position: 2, queue_length: 3 })
  assert.equal(texts['#analysis-status-text'], 'You are 2nd of 3 in the analysis queue')
  assert.equal(timers[1].delay, 3000)
})

test('no position request once the analysis has started', function () {
  const { context, requests, texts } = setup()
  startPolling(context, 'task-1')
  requests[0].success({ state: 'STARTED' })
  assert.equal(requests.length, 1)
  assert.equal(texts['#analysis-status-text'], 'Running AI analysis...')
})

test('positions are dropped after the user moved on to another case', function () {
  const { context, requests, texts } = setup()
  startPolling(context, 'task-1')
  requests[0].success({ state: 'PENDING' })
  vm.runInContext("currentCaseNumber = '08765432'", context)
  requests[1].success({ state: 'queued', position: 3, queue_length: 5 })
  assert.equal(texts['#analysis-status-text'], undefined)
})

test('a stale status reply cannot overwrite the newer loop', function () {
  const { context, requests, texts } = setup()
  startPolling(context, 'task-1')
  startPolling(context, 'task-2')
  requests[0].success({ state: 'STARTED' })
  assert.equal(texts['#analysis-status-text'], undefined)
  requests[1].success({ state: 'STARTED' })
  assert.equal(texts['#analysis-status-text'], 'Running AI analysis...')
})

test('a superseded loop stops requesting after its timer fires', function () {
  const { context, requests, timers, texts } = setup()
  startPolling(context, 'task-1')
  requests[0].success({ state: 'PENDING' })
  startPolling(context, 'task-2')
  requests[2].success({ state: 'STARTED' })
  timers[0].callback()
  requests[1].success({ state: 'queued', position: 1, queue_length: 3 })
  assert.equal(requests.length, 3)
  assert.equal(texts['#analysis-status-text'], 'Running AI analysis...')
})

test('resubmitting the analyzing case resumes its task instead of stacking a new one', function () {
  const { context, requests, texts } = setup()
  submitAccepted(context, requests, 'task-1')
  context.triggerAnalysis(false)
  assert.equal(posts(requests).length, 1)
  assert.equal(texts['#analysis-status-text'], 'Analysis already in progress...')
  assert.equal(last(requests).url, '/api/ai/status/task-1')
})

test('an expired stored analysis no longer blocks a fresh submission', function () {
  const { context, requests, storage } = setup()
  submitAccepted(context, requests, 'task-1')
  storeAnalysis(storage, 'task-1', '01234567', Date.now() - TWO_HOURS_MS - 1000)
  context.triggerAnalysis(false)
  assert.equal(posts(requests).length, 2)
  assert.equal(posts(requests)[1].url, '/api/ai/analyze/01234567')
})

test('submitting a different case still creates a new analysis', function () {
  const { context, requests } = setup()
  submitAccepted(context, requests, 'task-1')
  vm.runInContext("currentCaseNumber = '08765432'", context)
  context.triggerAnalysis(false)
  assert.equal(posts(requests).length, 2)
  assert.equal(posts(requests)[1].url, '/api/ai/analyze/08765432')
})

test('re-analyze bypasses the stored analysis and submits with force', function () {
  const { context, requests } = setup()
  submitAccepted(context, requests, 'task-1')
  context.triggerAnalysis(true)
  assert.equal(posts(requests).length, 2)
  assert.equal(posts(requests)[1].url, '/api/ai/analyze/01234567?force=true')
})

test('a page reload resumes polling the stored analysis', function () {
  const { context, requests, texts, storage } = setup()
  storeAnalysis(storage, 'task-1', '08765432', Date.now())
  context.resumeOngoingAnalysis()
  assert.equal(vm.runInContext('currentCaseNumber', context), '08765432')
  assert.equal(texts['#analysis-status-text'], 'Resuming analysis...')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, '/api/ai/status/task-1')
})

test('a page reload clears an expired or unreadable stored analysis', function () {
  for (const value of [JSON.stringify({ task_id: 'task-1', case_number: '01234567', started_at: Date.now() - TWO_HOURS_MS - 1000 }), '{not json']) {
    const { context, requests, storage } = setup()
    storage[STORAGE_KEY] = value
    context.resumeOngoingAnalysis()
    assert.equal(requests.length, 0)
    assert.equal(storage[STORAGE_KEY], undefined)
  }
})

test('re-analyze silences the old loop\'s in-flight reply before its POST returns', function () {
  const { context, requests, timers, texts } = setup()
  submitAccepted(context, requests, 'task-1')
  const oldStatusRequest = last(requests)
  context.triggerAnalysis(true)
  oldStatusRequest.success({ state: 'STARTED' })
  assert.equal(texts['#analysis-status-text'], 'Queuing analysis...')
  assert.equal(timers.length, 0)
})

test('re-analyze stops the old loop\'s pending timer before its POST returns', function () {
  const { context, requests, timers } = setup()
  submitAccepted(context, requests, 'task-1')
  last(requests).success({ state: 'STARTED' })
  assert.equal(timers.length, 1)
  context.triggerAnalysis(true)
  const before = requests.length
  timers[0].callback()
  assert.equal(requests.length, before)
})

test('a failed re-analyze keeps following the running analysis', function () {
  const { context, requests, texts, storage } = setup()
  submitAccepted(context, requests, 'task-1')
  context.triggerAnalysis(true)
  last(requests).error({ status: 500, responseJSON: { detail: 'boom' } })
  assert.equal(texts['#agent-alert'], 'Failed to start analysis: boom')
  assert.equal(texts['#analysis-status-text'], 'Analysis already in progress...')
  assert.equal(last(requests).url, '/api/ai/status/task-1')
  assert.equal(JSON.parse(storage[STORAGE_KEY]).task_id, 'task-1')
})

test('a late reply to an obsolete submission leaves the newer analysis alone', function () {
  const { context, requests, texts, storage } = setup()
  context.triggerAnalysis(false)
  const postA = last(requests)
  vm.runInContext("currentCaseNumber = '08765432'", context)
  submitAccepted(context, requests, 'task-b')
  const statusB = last(requests)
  postA.success({ task_id: 'task-a' })
  assert.equal(JSON.parse(storage[STORAGE_KEY]).task_id, 'task-b')
  assert.equal(last(requests), statusB)
  statusB.success({ state: 'STARTED' })
  assert.equal(texts['#analysis-status-text'], 'Running AI analysis...')
})

test('a failed obsolete submission stays silent', function () {
  const { context, requests, texts } = setup()
  context.triggerAnalysis(false)
  const postA = last(requests)
  vm.runInContext("currentCaseNumber = '08765432'", context)
  submitAccepted(context, requests, 'task-b')
  postA.error({ status: 500, responseJSON: { detail: 'boom' } })
  assert.equal(texts['#agent-alert'], undefined)
})

test('a stale SUCCESS reply still clears its own saved analysis', function () {
  const { context, requests, storage, texts } = setup()
  submitAccepted(context, requests, 'task-1')
  vm.runInContext("currentCaseNumber = '08765432'", context)
  last(requests).success({ state: 'SUCCESS' })
  assert.equal(storage[STORAGE_KEY], undefined)
  // Stale: no rendering or report lookup for the case the user left.
  assert.equal(texts['#analysis-status-text'], 'Task queued. Polling for completion...')
  assert.equal(requests.filter(function (r) { return r.url.startsWith('/api/ai/report/') }).length, 0)
})

test('a finished task never clears a newer saved analysis', function () {
  const { context, requests, storage } = setup()
  submitAccepted(context, requests, 'task-1')
  const oldStatusRequest = last(requests)
  vm.runInContext("currentCaseNumber = '08765432'", context)
  submitAccepted(context, requests, 'task-2')
  oldStatusRequest.success({ state: 'FAILURE' })
  assert.equal(JSON.parse(storage[STORAGE_KEY]).task_id, 'task-2')
})

test('saving the same task again keeps its start time', function () {
  const { context, storage } = setup()
  const startedAt = Date.now() - 60 * 60 * 1000
  storeAnalysis(storage, 'task-1', '01234567', startedAt)
  context.saveActiveAnalysis('task-1', '01234567')
  assert.equal(JSON.parse(storage[STORAGE_KEY]).started_at, startedAt)
  context.saveActiveAnalysis('task-2', '01234567')
  assert.notEqual(JSON.parse(storage[STORAGE_KEY]).started_at, startedAt)
})

test('the task is saved under the submitted case even after a case switch', function () {
  const { context, requests, storage } = setup()
  context.triggerAnalysis(false)
  vm.runInContext("currentCaseNumber = '08765432'", context)
  last(requests).success({ task_id: 'task-1' })
  assert.equal(JSON.parse(storage[STORAGE_KEY]).case_number, '01234567')
  // The loop for the case the user left ends without polling.
  assert.equal(posts(requests).length, requests.length)
})
