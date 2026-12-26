window.BackendCodingAPIImplementations.ai = {
async workspaceBinding(action, payload) {
    const endpoint = window.BackendCodingConfig?.workspaceBindingEndpoint;
    if (!endpoint || !['workspaces', 'discover', 'challenge', 'confirm', 'status', 'inspect', 'disconnect'].includes(action)) {
      throw new Error('현재 실행 환경은 프로젝트 저장소 연결을 지원하지 않습니다.');
    }
    const response = await fetchWithIdle(`${endpoint}/${action}`, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    }, 30000);
    if (!response.ok) throw await this.createResponseError(response);
    return response.json();
  },
async gitRead(action, payload) {
    if (!this.browserGitSession) throw Object.assign(new Error('현재 프로젝트 폴더의 Git을 다시 확인해주세요.'), { status: 409 });
    return this.browserGitSession.read(action, payload);
  },
async planBackendContext(payload, signal) {
    const response = await fetchWithIdle(`${this.baseURL}/backend/context-plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal
    }, this.requestIdleMs);

    if (!response.ok) throw await this.createResponseError(response);
    return response.json();
  },
async summarizeBackendConversation(payload, signal) {
    const response = await fetchWithIdle(`${this.baseURL}/backend/conversation-summary`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal
    }, this.requestIdleMs);
    if (!response.ok) throw await this.createResponseError(response);
    return response.json();
  },
async generateBackendConversationTitle(payload, signal) {
    const response = await fetchWithIdle(`${this.baseURL}/backend/conversation-title`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal
    }, this.requestIdleMs);
    if (!response.ok) throw await this.createResponseError(response);
    return response.json();
  },
async syncBackendContextIndex(payload, signal) {
    const response = await fetchWithIdle(`${this.baseURL}/backend/context-index`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal
    }, this.requestIdleMs);

    if (!response.ok) throw await this.createResponseError(response);
    return response.json();
  },
async expandBackendContext(payload, signal) {
    const response = await fetchWithIdle(`${this.baseURL}/backend/context-expand`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal
    }, this.requestIdleMs);

    if (!response.ok) throw await this.createResponseError(response);
    return response.json();
  },
async answerWebTerminal(payload, signal) {
    const response = await fetchWithIdle(`${this.baseURL}/backend/terminal-result`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal
    }, this.requestIdleMs);
    if (!response.ok) throw await this.createResponseError(response);
    return response.json();
  },
async *generateBackendCode(payload, signal) {
    const response = await fetchWithIdle(`${this.baseURL}/backend/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal
    }, this.streamByteIdleMs);

    if (!response.ok) throw await this.createResponseError(response);

    yield* this.processStream(response, { idleMs: this.streamByteIdleMs, signal });
  },
async checkSyntax(payload, signal) {
    const response = await fetchWithIdle(`${this.baseURL}/backend/syntax-check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal
    }, this.requestIdleMs);

    if (!response.ok) throw await this.createResponseError(response);

    return response.json();
  }
};
