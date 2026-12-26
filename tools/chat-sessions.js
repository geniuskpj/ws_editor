// [AI_CODING_01][MINSEUNGJUN] chat/chat-sessions: existing state and behavior.
let codingMarkdownPreviewParser;

window.BackendCodingModules['chat-chat-sessions'] = {
  data() {
    return {
inlineRenameChatSessionId: '',
inlineRenameChatName: '',
chatSessionCanScrollLeft: false,
chatSessionCanScrollRight: false,
chatTabScrollbar: { visible: false, width: 100, left: 0 },
chatTabScrollbarDrag: null,
statusText: '',
summary: '',
expandedUserMessages: {},
chatSessions: [],
activeChatSessionId: '',
chatMessages: [],
draggedQueuedRequestId: '',
dragOverQueuedRequestId: '',
dragOverQueuedRequestPosition: '',
dragOverQueuedRequestBoundaryIndex: -1,
chatSessionContextMenuOpen: false,
chatSessionContextMenuId: '',
chatSessionContextMenuX: 0,
chatSessionContextMenuY: 0,
draggedChatSessionId: '',
dragOverChatSessionId: '',
dragOverChatSessionPosition: ''
    };
  },
  computed: {
    chatPreviewProgress() {
      const preview = this.generatedPreview;
      if (!preview || preview.projectId !== this.activeProjectId) return null;
      if (preview.state === 'saving') return preview.state;
      if (preview.state === 'starting') return [preview.state, this.runtimeNotice, !!preview.runId];
      return null;
    }
  },
  watch: {
    chatPreviewProgress(progress) {
      const history = this.$refs.chatHistory;
      if (progress && history && history.scrollHeight - history.clientHeight - history.scrollTop <= 8) {
        this.scrollChatToBottom();
      }
    },
chatMessages: {
      handler: 'handleActiveChatStateChanged',
      deep: true
    }
  },
  methods: {
createChatSession(title = '새 대화') {
      const now = new Date().toISOString();
      return {
        id: this.createUsageRequestId(),
        title,
        titleSource: title === '새 대화' ? 'default' : 'manual',
        messages: [],
        prompt: '',
        attachedImages: [],
        summary: '',
        operationMode: 'auto',
        createdAt: now,
        conversation_summary: '',
        summarized_through_message_id: '',
        summary_revision: 0,
        queuedRequests: [],
        editingQueuedRequestId: '',
        editingQueuedRequestStatus: '',
        editingQueuedRequestOperationMode: '',
        updatedAt: now
      };
    },
ensureChatSessionAvailable() {
      if (this.chatSessions.length) return this.getActiveChatSession();
      const session = this.createChatSession();
      this.chatSessions = [session];
      this.activeChatSessionId = session.id;
      this.chatMessages = [];
      return session;
    },
getActiveChatSession() {
      return this.chatSessions.find(session => session.id === this.activeChatSessionId) || null;
    },
getQueuedRequests(session = this.getActiveChatSession()) {
      if (!session) return [];
      if (!Array.isArray(session.queuedRequests)) session.queuedRequests = [];
      return session.queuedRequests;
    },
getEditingQueuedRequest(session = this.getActiveChatSession()) {
      if (!session?.editingQueuedRequestId) return null;
      return this.getQueuedRequests(session).find(
        request => request.id === session.editingQueuedRequestId
      ) || null;
    },
resolveOperationMode(prompt, requestedMode = this.operationMode) {
      if (requestedMode === 'ask') return 'ask';
      if (requestedMode === 'edit') return 'edit';
      return 'auto';
    },
submitPrompt() {
      const session = this.getActiveChatSession();
      const queuedRequests = this.getQueuedRequests(session);
      if (!session || (!this.prompt.trim() && !this.attachedImages.length)) return;
      this.promptHistory = null;
      const editingRequest = this.getEditingQueuedRequest(session);
      if (editingRequest) {
        editingRequest.prompt = this.prompt;
        editingRequest.attachedImages = this.attachedImages.map(image => ({ ...image }));
        editingRequest.model = this.selectedModelId || undefined;
        editingRequest.modelName = this.selectedModel?.model_name || '';
        editingRequest.operationMode = this.operationMode;
        editingRequest.status = session.editingQueuedRequestStatus || 'paused';
        session.editingQueuedRequestId = '';
        session.editingQueuedRequestStatus = '';
        session.editingQueuedRequestOperationMode = '';
        this.prompt = '';
        this.attachedImages = [];
        this.attachmentUndoHistory = [];
        this.attachmentRedoHistory = [];
        this.closePromptMentionMenu();
        this.syncActiveChatSession();
        this.scheduleProjectSave();
        this.$nextTick(() => this.adjustPromptBoxHeight());
        if (!this.isActiveChatGenerating() && queuedRequests[0]?.status === 'queued') {
          return this.runQueuedRequest(session);
        }
        return;
      }
      if (queuedRequests.length >= BACKEND_MAX_QUEUED_REQUESTS) return;
      if (!this.isActiveChatGenerating() && !queuedRequests.length) return this.generate();
      queuedRequests.push({
        id: `queued-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        prompt: this.prompt,
        attachedImages: this.attachedImages.map(image => ({ ...image })),
        model: this.selectedModelId || undefined,
        modelName: this.selectedModel?.model_name || '',
        operationMode: this.operationMode,
        status: 'queued',
        createdAt: new Date().toISOString()
      });
      this.prompt = '';
      this.attachedImages = [];
      this.attachmentUndoHistory = [];
      this.attachmentRedoHistory = [];
      this.closePromptMentionMenu();
      this.syncActiveChatSession();
      this.scheduleProjectSave();
      this.$nextTick(() => this.adjustPromptBoxHeight());
    },
cancelQueuedRequest(requestId) {
      const session = this.getActiveChatSession();
      if (!session) return;
      session.queuedRequests = this.getQueuedRequests(session).filter(request => request.id !== requestId);
      if (session.editingQueuedRequestId === requestId) {
        session.editingQueuedRequestId = '';
        session.editingQueuedRequestStatus = '';
        session.editingQueuedRequestOperationMode = '';
        this.prompt = '';
        this.attachedImages = [];
        this.syncActiveChatSession();
      }
      this.scheduleProjectSave();
    },
editQueuedRequest(requestId) {
      const session = this.getActiveChatSession();
      const queued = this.getQueuedRequests(session).find(request => request.id === requestId);
      if (!queued) return;
      const editingRequest = this.getEditingQueuedRequest(session);
      if (editingRequest?.id === requestId) return;
      let previousOperationMode = this.operationMode;
      if (editingRequest) {
        editingRequest.status = session.editingQueuedRequestStatus || 'paused';
        previousOperationMode = session.editingQueuedRequestOperationMode || this.operationMode;
        session.editingQueuedRequestId = '';
        session.editingQueuedRequestStatus = '';
        session.editingQueuedRequestOperationMode = '';
      }
      this.prompt = queued.prompt;
      this.attachedImages = (queued.attachedImages || []).map(image => ({ ...image }));
      session.editingQueuedRequestOperationMode = previousOperationMode;
      this.operationMode = ['auto', 'ask', 'edit'].includes(queued.operationMode) ? queued.operationMode : 'auto';
      session.editingQueuedRequestId = requestId;
      session.editingQueuedRequestStatus = queued.status;
      queued.status = 'paused';
      this.scheduleProjectSave();
      this.syncActiveChatSession();
      this.$nextTick(() => {
        this.adjustPromptBoxHeight();
        this.$refs.promptBox?.focus();
      });
    },
cancelQueuedRequestEdit() {
      const session = this.getActiveChatSession();
      const editingRequest = this.getEditingQueuedRequest(session);
      if (!editingRequest) return;
      editingRequest.status = session.editingQueuedRequestStatus || 'paused';
      const previousOperationMode = session.editingQueuedRequestOperationMode;
      session.editingQueuedRequestId = '';
      session.editingQueuedRequestStatus = '';
      session.editingQueuedRequestOperationMode = '';
      this.prompt = '';
      this.attachedImages = [];
      this.attachmentUndoHistory = [];
      this.attachmentRedoHistory = [];
      if (['auto', 'ask', 'edit'].includes(previousOperationMode)) {
        this.operationMode = previousOperationMode;
      }
      this.closePromptMentionMenu();
      this.syncActiveChatSession();
      this.scheduleProjectSave();
      this.$nextTick(() => this.adjustPromptBoxHeight());
      if (!this.isActiveChatGenerating() && this.getQueuedRequests(session)[0]?.status === 'queued') {
        return this.runQueuedRequest(session);
      }
    },
async runQueuedRequest(session = this.getActiveChatSession()) {
      const queuedRequests = this.getQueuedRequests(session);
      if (!queuedRequests.length || queuedRequests[0].status !== 'queued'
        || this.isChatSessionGenerating(session.id) || !this.chatSessions.includes(session)) return;
      const queued = queuedRequests.shift();
      this.scheduleProjectSave();
      try {
        await this.generate(queued, session);
      } catch (error) {
        session.queuedRequests.unshift({ ...queued, status: 'paused' });
        session.queuedRequests.forEach(request => { request.status = 'paused'; });
        this.scheduleProjectSave();
        this.appendLog(`[${session.title}] 예약 질문 실행을 보류했습니다: ${error.message}`);
      }
    },
resumeQueuedRequests(session = this.getActiveChatSession()) {
      const queuedRequests = this.getQueuedRequests(session);
      if (!queuedRequests.length || this.getEditingQueuedRequest(session)
        || this.isChatSessionGenerating(session.id)) return;
      queuedRequests.forEach(request => { request.status = 'queued'; });
      return this.runQueuedRequest(session);
    },
startQueuedRequestDrag(requestId, event) {
      if (!this.getQueuedRequests().some(request => request.id === requestId)) {
        event.preventDefault();
        return;
      }
      this.draggedQueuedRequestId = requestId;
      this.dragOverQueuedRequestId = '';
      this.dragOverQueuedRequestPosition = '';
      this.dragOverQueuedRequestBoundaryIndex = -1;
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', requestId);
        const dragImage = event.currentTarget.closest('.queued-prompt-item');
        if (dragImage) event.dataTransfer.setDragImage(dragImage, 0, 0);
      }
    },
handleQueuedRequestDragOver(requestId, event) {
      if (!this.draggedQueuedRequestId) {
        this.dragOverQueuedRequestId = '';
        this.dragOverQueuedRequestPosition = '';
        this.dragOverQueuedRequestBoundaryIndex = -1;
        return;
      }
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      const queuedRequests = this.getQueuedRequests();
      const targetIndex = queuedRequests.findIndex(request => request.id === requestId);
      if (targetIndex < 0) return;
      const rect = event.currentTarget.getBoundingClientRect();
      const middle = rect.top + rect.height / 2;
      const hysteresis = Math.min(6, rect.height * 0.2);
      let boundaryIndex = event.clientY < middle ? targetIndex : targetIndex + 1;
      if (Math.abs(event.clientY - middle) <= hysteresis
        && [targetIndex, targetIndex + 1].includes(this.dragOverQueuedRequestBoundaryIndex)) {
        boundaryIndex = this.dragOverQueuedRequestBoundaryIndex;
      }
      this.dragOverQueuedRequestBoundaryIndex = boundaryIndex;
      const sourceIndex = queuedRequests.findIndex(request => request.id === this.draggedQueuedRequestId);
      const finalIndex = boundaryIndex > sourceIndex ? boundaryIndex - 1 : boundaryIndex;
      if (sourceIndex < 0 || finalIndex === sourceIndex) {
        this.dragOverQueuedRequestId = '';
        this.dragOverQueuedRequestPosition = '';
        return;
      }
      if (boundaryIndex === 0) {
        this.dragOverQueuedRequestId = queuedRequests[0].id;
        this.dragOverQueuedRequestPosition = 'before';
      } else {
        this.dragOverQueuedRequestId = queuedRequests[boundaryIndex - 1].id;
        this.dragOverQueuedRequestPosition = 'after';
      }
    },
handleQueuedRequestDrop() {
      const session = this.getActiveChatSession();
      const queuedRequests = this.getQueuedRequests(session);
      const sourceIndex = queuedRequests.findIndex(request => request.id === this.draggedQueuedRequestId);
      const targetRequest = queuedRequests.find(request => request.id === this.dragOverQueuedRequestId);
      if (sourceIndex < 0 || !targetRequest
        || !['before', 'after'].includes(this.dragOverQueuedRequestPosition)) {
        this.finishQueuedRequestDrag();
        return;
      }
      const previousOrder = queuedRequests.map(request => request.id).join('\n');
      const [draggedRequest] = queuedRequests.splice(sourceIndex, 1);
      const targetIndex = queuedRequests.findIndex(request => request.id === targetRequest.id);
      const insertIndex = targetIndex + (this.dragOverQueuedRequestPosition === 'after' ? 1 : 0);
      queuedRequests.splice(insertIndex, 0, draggedRequest);
      this.finishQueuedRequestDrag();
      if (queuedRequests.map(request => request.id).join('\n') !== previousOrder) this.scheduleProjectSave();
    },
moveQueuedRequest(requestId, offset) {
      const queuedRequests = this.getQueuedRequests();
      const sourceIndex = queuedRequests.findIndex(request => request.id === requestId);
      const targetIndex = sourceIndex + offset;
      if (sourceIndex < 0 || targetIndex < 0 || targetIndex >= queuedRequests.length) return;
      const [request] = queuedRequests.splice(sourceIndex, 1);
      queuedRequests.splice(targetIndex, 0, request);
      this.scheduleProjectSave();
    },
finishQueuedRequestDrag(event = null) {
      this.draggedQueuedRequestId = '';
      this.dragOverQueuedRequestId = '';
      this.dragOverQueuedRequestPosition = '';
      this.dragOverQueuedRequestBoundaryIndex = -1;
      event?.currentTarget?.blur();
    },
addGenerationMessage(session, role, content, options = {}) {
      if (session.id === this.activeChatSessionId) return this.addChatMessage(role, content, options);
      const { modelName = '', apiModelId = '', imagePreviews } = options;
      const now = new Date();
      const message = { id: `${now.getTime()}-${Math.random().toString(16).slice(2)}`,
        role, content, modelName, apiModelId, ...(imagePreviews?.length ? { imagePreviews } : {}),
        status: role === 'assistant' ? 'pending' : 'completed',
        time: this.formatChatTime(), createdAt: now.toISOString() };
      session.messages.push(message);
      return message.id;
    },
getConversationPairs(session) {
      const pairs = [];
      let userMessage = null;
      let assistantParts = [];
      const finishPair = () => {
        if (userMessage && assistantParts.length) {
          const changedPaths = [...new Set(assistantParts.flatMap(part => (part.changedFiles || []).map(change => change.path)))]
            .filter(path => typeof path === 'string' && path.length <= 500
              && !path.startsWith('/') && !/[:\\\0\r\n]/.test(path)
              && path.split('/').every(part => part && part !== '.' && part !== '..'))
            .slice(0, 48);
          const status = assistantParts.some(part => !part.aiChangeRevertedAt && part.applicationStatus === 'applied')
            ? 'applied' : assistantParts.some(part => part.aiChangeRevertedAt) ? 'reverted' : 'not_applied';
          pairs.push({ throughMessageId: assistantParts.at(-1).id, messages: [
            { role: 'user', content: userMessage.content },
            { role: 'assistant',
              content: assistantParts.map(part => this.sanitizeAssistantMessage(part.content)).join('\n\n').slice(-12000),
              changed_paths: changedPaths, application_status: status }
          ] });
        }
        userMessage = null;
        assistantParts = [];
      };
      for (const message of session?.messages || []) {
        if (message.role === 'user') {
          finishPair();
          userMessage = message;
        } else if (message.role === 'assistant' && userMessage) {
          if (message.status === 'completed') assistantParts.push(message);
          if (!message.terminalCheckpoint) finishPair();
        }
      }
      finishPair();
      return pairs;
    },
getConversationHistory(session) {
      const allPairs = this.getConversationPairs(session);
      const throughIndex = allPairs.findIndex(pair => pair.throughMessageId === session?.summarized_through_message_id);
      const pairs = allPairs.slice(throughIndex + 1).map(pair => pair.messages);
      const history = [];
      let tokens = 0;
      const configuredMaxTurns = Number.isInteger(this.chatHistoryMaxTurns)
        ? this.chatHistoryMaxTurns
        : BACKEND_CHAT_HISTORY_DEFAULT_TURNS;
      const maxTurns = Math.min(
        BACKEND_CHAT_HISTORY_MAX_TURNS,
        Math.max(BACKEND_CHAT_HISTORY_MIN_TURNS, configuredMaxTurns)
      );
      for (const pair of pairs.slice(-maxTurns).reverse()) {
        if (pair.some(message => !message.content || message.content.length > 12000)) break;
        const pairTokens = pair.reduce((total, message) => {
          const metadata = message.role === 'assistant'
            ? `\n[Recorded application state: ${JSON.stringify({
                application_status: message.application_status,
                changed_paths: message.changed_paths
              })}]` : '';
          return total + Math.ceil(new TextEncoder().encode(message.content + metadata).length / 4) + 8;
        }, 0);
        if (tokens + pairTokens > BACKEND_CHAT_HISTORY_TOKEN_BUDGET) break;
        history.unshift(...pair);
        tokens += pairTokens;
      }
      return history;
    },
invalidateConversationSummary(session) {
      session.conversation_summary = '';
      session.summarized_through_message_id = '';
      session.summary_revision = (session.summary_revision || 0) + 1;
      this.scheduleProjectSave();
    },
getConversationSummaryBatches(messages) {
      const batches = [];
      let batch = [];
      let bytes = 0;
      for (const message of messages) {
        const characters = Array.from(message.content);
        for (let start = 0; start < characters.length; start += 3000) {
          const part = { ...message, content: characters.slice(start, start + 3000).join(''),
            changed_paths: (message.changed_paths || []).slice(0, 12) };
          const size = new TextEncoder().encode(JSON.stringify(part)).length;
          if (batch.length && (bytes + size > 24000 || batch.length >= 12)) {
            batches.push(batch);
            batch = [];
            bytes = 0;
          }
          batch.push(part);
          bytes += size;
        }
      }
      if (batch.length) batches.push(batch);
      return batches;
    },
async prepareConversationSummary(session, task, payload) {
      const pairs = task.conversationPairs;
      let throughIndex = pairs.findIndex(pair => pair.throughMessageId === session.summarized_through_message_id);
      if (session.summarized_through_message_id && throughIndex < 0) this.invalidateConversationSummary(session);
      const expiredPairs = pairs.slice(throughIndex + 1, pairs.length - task.history.length / 2);
      try {
        if (expiredPairs.length && !this.api?.summarizeBackendConversation) throw new Error('요약 API를 사용할 수 없습니다.');
        for (const pair of expiredPairs) {
          const baseRevision = session.summary_revision || 0;
          let revision = baseRevision;
          let summary = session.conversation_summary || '';
          this.setGenerationStatus(task.sessionId, '이전 대화의 요구사항과 결정을 요약하고 있습니다.');
          for (const messages of this.getConversationSummaryBatches(pair.messages)) {
            const response = await this.api.summarizeBackendConversation({
              conversation_summary: summary,
              messages,
              summarized_through_message_id: pair.throughMessageId,
              summary_revision: revision,
              model: payload.model,
              db_name: payload.db_name,
              usage_context: payload.usage_context
            }, task.controller.signal);
            if (response?.token_usage && task.tokenUsage) {
              task.tokenUsage.input += Math.max(0, Number(response.token_usage.input_tokens) || 0);
              task.tokenUsage.output += Math.max(0, Number(response.token_usage.output_tokens) || 0);
              task.tokenUsage.cash += Math.max(0, Number(response.token_usage.cached_tokens) || 0);
              task.tokenUsage.total += Math.max(0, Number(response.token_usage.total_tokens) || 0);
            }
            if (task.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
            if (this.activeProjectId !== task.projectId
              || !this.chatSessions.includes(session)
              || (session.summary_revision || 0) !== baseRevision) {
              throw new Error('대화 상태가 변경되어 이전 요약 결과를 적용하지 않았습니다.');
            }
            if (typeof response?.conversation_summary !== 'string' || !response.conversation_summary.trim()
              || new TextEncoder().encode(response.conversation_summary).length > 6000
              || response.summarized_through_message_id !== pair.throughMessageId
              || response.summary_revision !== revision + 1) {
              throw new Error('대화 요약 응답이 올바르지 않습니다.');
            }
            summary = response.conversation_summary;
            revision = response.summary_revision;
          }
          session.conversation_summary = summary;
          session.summarized_through_message_id = pair.throughMessageId;
          session.summary_revision = revision;
          this.scheduleProjectSave();
        }
      } catch (error) {
        if (error.name === 'AbortError') throw error;
        const warning = '이전 대화 요약을 완료하지 못해 일부 과거 맥락이 빠질 수 있습니다. 다음 요청에서 다시 시도합니다.';
        this.appendLog(`[${session.title}] ${warning} (${error.message})`);
        if (this.activeChatSessionId === session.id) {
          this.addChatMessage('notice', warning);
          this.syncActiveChatSession();
        }
      }
      task.conversationSummary = session.conversation_summary || '';
      payload.conversation_summary = task.conversationSummary;
    },
getConversationTitleInput(userMessage) {
      const characters = Array.from(String(userMessage || '').trim());
      if (characters.length <= 6000) return characters.join('');
      return `${characters.slice(0, 3000).join('')}\n\n[중간 내용 생략]\n\n${characters.slice(-3000).join('')}`;
    },
getConversationFallbackTitle(userMessage) {
      return String(userMessage || '').trim().replace(/\s+/g, ' ').slice(0, 14) || '새 대화';
    },
normalizeRestoredChatSessionTitle(session, index = 0) {
      const messages = Array.isArray(session?.messages) ? session.messages : [];
      const firstUserMessage = messages.find(message => (
        message?.role === 'user' && String(message.content || '').trim()
      ));
      const storedTitle = typeof session?.title === 'string' && session.title.trim()
        ? session.title.trim()
        : `대화 ${index + 1}`;
      const validSources = ['default', 'pending', 'fallback', 'ai', 'manual'];
      const hasValidTitleSource = validSources.includes(session?.titleSource);
      let titleSource = hasValidTitleSource ? session.titleSource : 'manual';
      let title = storedTitle;

      if (storedTitle === '새 대화' && firstUserMessage && (titleSource !== 'manual' || !hasValidTitleSource)) {
        title = this.getConversationFallbackTitle(firstUserMessage.content);
        titleSource = 'fallback';
      } else if (titleSource === 'pending') {
        titleSource = firstUserMessage ? 'fallback' : 'default';
      } else if (!hasValidTitleSource && storedTitle === '새 대화') {
        titleSource = 'default';
      }
      return { title, titleSource };
    },
async generateConversationTitle(session, userMessage, dbName, usageContext) {
      if (session?.titleSource !== 'default') return;
      const sessionId = session.id;
      const fallbackTitle = this.getConversationFallbackTitle(userMessage);
      if (!this.api?.generateBackendConversationTitle) {
        session.title = fallbackTitle;
        session.titleSource = 'fallback';
        session.updatedAt = new Date().toISOString();
        this.scheduleProjectSave();
        return;
      }
      session.titleSource = 'pending';
      session.updatedAt = new Date().toISOString();
      this.scheduleProjectSave();
      try {
        const response = await this.api.generateBackendConversationTitle({
          user_message: this.getConversationTitleInput(userMessage),
          db_name: dbName,
          usage_context: usageContext
        });
        const currentSession = this.chatSessions.find(item => item.id === sessionId);
        if (!currentSession || currentSession.titleSource !== 'pending') return;
        const title = String(response?.title || '').trim().replace(/\s+/g, ' ').slice(0, 14);
        if (!title) throw new Error('대화 이름 응답이 비어 있습니다.');
        currentSession.title = title;
        currentSession.titleSource = 'ai';
        currentSession.updatedAt = new Date().toISOString();
        this.scheduleProjectSave();
      } catch (error) {
        const currentSession = this.chatSessions.find(item => item.id === sessionId);
        if (currentSession?.titleSource === 'pending') {
          currentSession.title = fallbackTitle;
          currentSession.titleSource = 'fallback';
          currentSession.updatedAt = new Date().toISOString();
        }
        this.scheduleProjectSave();
        this.appendLog(`[${currentSession?.title || fallbackTitle}] 대화 이름 자동 생성을 건너뛰었습니다: ${error.message}`);
      }
    },
setSessionMessageState(sessionId, messageId, status, applicationStatus = 'not_applied', terminalCheckpoint = false) {
      const session = this.chatSessions.find(item => item.id === sessionId);
      const messages = [
        session?.messages.find(item => item.id === messageId),
        this.chatMessages.find(item => item.id === messageId)
      ];
      messages.filter(Boolean).forEach(message => {
        message.status = status;
        message.applicationStatus = applicationStatus;
        if (terminalCheckpoint) message.terminalCheckpoint = true;
      });
      this.scheduleProjectSave();
    },
setSessionMessageImages(sessionId, messageId, imagePreviews) {
      const session = this.chatSessions.find(item => item.id === sessionId);
      const storedMessage = session?.messages.find(item => item.id === messageId);
      const activeMessage = sessionId === this.activeChatSessionId && this.chatMessages.find(item => item.id === messageId);
      if (storedMessage) storedMessage.imagePreviews = imagePreviews;
      if (activeMessage) activeMessage.imagePreviews = imagePreviews;
    },
setSessionMessageApiModel(sessionId, messageId, apiModelId) {
      const session = this.chatSessions.find(item => item.id === sessionId);
      const storedMessage = session?.messages.find(item => item.id === messageId);
      const activeMessage = sessionId === this.activeChatSessionId && this.chatMessages.find(item => item.id === messageId);
      if (storedMessage) storedMessage.apiModelId = apiModelId;
      if (activeMessage) activeMessage.apiModelId = apiModelId;
    },
setSessionMessageNotice(sessionId, messageId, notice) {
      const normalizedNotice = {
        title: String(notice?.title || '안내'),
        content: String(notice?.content || '')
      };
      if (['status', 'warning'].includes(notice?.tone)) normalizedNotice.tone = notice.tone;
      const session = this.chatSessions.find(item => item.id === sessionId);
      const messages = [
        session?.messages.find(item => item.id === messageId),
        this.chatMessages.find(item => item.id === messageId)
      ];
      messages.filter(Boolean).forEach(message => {
        message.systemNotice = { ...normalizedNotice };
      });
      this.scheduleProjectSave();
    },
isPreviewStatusNotice(notice) {
      if (notice?.tone) return notice.tone === 'status';
      return notice?.title === '미리보기' && [
        '미리보기를 중지했습니다.',
        '미리보기를 재시작했습니다.',
        '미리보기가 이미 실행 중입니다.',
        '미리보기가 이미 실행 중입니다. 코드 변경을 반영하려면 미리보기에서 재시작하세요.',
        '변경 사항을 저장하고 실행 중인 미리보기를 새로고침했습니다.'
      ].includes(notice.content);
    },
isChatSessionGenerating(sessionId) {
      return !!this.generationTasks[sessionId];
    },
isActiveChatGenerating() {
      return this.isChatSessionGenerating(this.activeChatSessionId);
    },
isGeneratingUserMessage(message) {
      const task = this.generationTasks[this.activeChatSessionId];
      return message?.role === 'user' && !!task && task.requestMessageId === message.id;
    },
getActiveChatStatus() {
      return this.generationTasks[this.activeChatSessionId]?.statusText || this.statusText;
    },
setGenerationStatus(sessionId, statusText) {
      const task = this.generationTasks[sessionId];
      if (task) task.statusText = statusText;
      if (sessionId === this.activeChatSessionId) this.statusText = statusText;
    },
async waitForEarlierGenerationTasks(task) {
      while (Object.values(this.generationTasks).some(item => (
        item.sessionId !== task.sessionId && item.order < task.order
      ))) {
        if (task.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (task.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
    },
updateSessionChatMessage(sessionId, messageId, content) {
      const session = this.chatSessions.find(item => item.id === sessionId);
      if (!session) return;
      const message = session.messages.find(item => item.id === messageId);
      if (message) message.content = content;
      session.updatedAt = new Date().toISOString();
      if (sessionId === this.activeChatSessionId) {
        const visibleMessage = this.chatMessages.find(item => item.id === messageId);
        if (visibleMessage) visibleMessage.content = content;
        this.scrollChatToBottom();
      }
      this.scheduleProjectSave();
    },
syncActiveChatSession() {
      const session = this.getActiveChatSession();
      if (!session) return;
      session.messages = this.chatMessages.map(message => ({ ...message }));
      session.prompt = this.prompt;
      session.attachedImages = this.attachedImages.map(image => ({ ...image }));
      session.summary = this.summary;
      session.operationMode = this.operationMode;
      session.updatedAt = new Date().toISOString();
    },
loadChatSession(session) {
      if (!session) return;
      this.promptHistory = null;
      this.chatMessages = session.messages.map(message => ({ ...message }));
      this.loadChatImageSources?.();
      this.prompt = session.prompt || '';
      this.attachedImages = session.attachedImages.map(image => ({ ...image }));
      this.attachmentUndoHistory = [];
      this.attachmentRedoHistory = [];
      this.summary = session.summary || '';
      this.operationMode = ['auto', 'ask', 'edit'].includes(session.operationMode)
        ? session.operationMode
        : 'auto';
      this.statusText = this.generationTasks[session.id]?.statusText || '';
      this.expandedUserMessages = {};
      this.closeChatSessionContextMenu();
      this.$nextTick(() => {
        this.adjustPromptBoxHeight();
        this.scrollChatToBottom();
        this.scrollActiveChatSessionIntoView(false);
      });
    },
handleActiveChatStateChanged() {
      this.syncActiveChatSession();
      this.scheduleProjectSave();
    },
addChatSession() {
      this.syncActiveChatSession();
      const session = this.createChatSession();
      this.chatSessions.push(session);
      this.activeChatSessionId = session.id;
      this.loadChatSession(session);
      this.scheduleProjectSave();
    },
switchChatSession(sessionId) {
      if (sessionId === this.activeChatSessionId) return;
      const session = this.chatSessions.find(item => item.id === sessionId);
      if (!session) return;
      this.syncActiveChatSession();
      this.activeChatSessionId = session.id;
      this.loadChatSession(session);
      this.scheduleProjectSave();
    },
startChatSessionDrag(event, session) {
      if (!session || event.target.closest('.chat-session-close, .chat-session-rename-input')) {
        event.preventDefault();
        return;
      }
      this.closeChatSessionContextMenu();
      this.draggedChatSessionId = session.id;
      this.dragOverChatSessionId = '';
      this.dragOverChatSessionPosition = '';
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData(BACKEND_INTERNAL_DRAG_MIME, 'chat-tab');
        event.dataTransfer.setData('text/plain', session.id);
        event.dataTransfer.setDragImage(event.currentTarget, 0, 0);
      }
    },
handleChatSessionDragOver(event, session) {
      if (!this.draggedChatSessionId) return;
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      if (!session) {
        this.dragOverChatSessionId = '';
        this.dragOverChatSessionPosition = '';
        return;
      }
      const rect = event.currentTarget.getBoundingClientRect();
      const position = event.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
      this.setChatSessionDragTarget(session, position);
    },
setChatSessionDragTarget(session, position) {
      const sourceIndex = this.chatSessions.findIndex(item => item.id === this.draggedChatSessionId);
      let targetIndex = this.chatSessions.findIndex(item => item.id === session?.id);
      if (position === 'after' && targetIndex >= 0 && targetIndex < this.chatSessions.length - 1) {
        targetIndex += 1;
        session = this.chatSessions[targetIndex];
        position = 'before';
      }
      const unchanged = sourceIndex < 0
        || targetIndex < 0
        || sourceIndex === targetIndex
        || (position === 'before' && sourceIndex === targetIndex - 1)
        || (position === 'after' && sourceIndex === targetIndex + 1);
      this.dragOverChatSessionId = unchanged ? '' : session.id;
      this.dragOverChatSessionPosition = unchanged ? '' : position;
    },
handleChatSessionTabsDragOver(event) {
      if (!this.draggedChatSessionId) return;
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      const tabs = event.currentTarget;
      const targets = Array.from(tabs.querySelectorAll('.chat-session-tab-wrap'))
        .filter(element => !element.classList.contains('dragging'));
      if (!targets.length) return;

      const target = targets.find(element => {
        const rect = element.getBoundingClientRect();
        return event.clientX < rect.left + rect.width / 2;
      });
      const targetElement = target || targets[targets.length - 1];
      const targetIndex = Array.from(tabs.querySelectorAll('.chat-session-tab-wrap')).indexOf(targetElement);
      const session = this.chatSessions[targetIndex];
      this.setChatSessionDragTarget(session, target ? 'before' : 'after');
    },
handleChatSessionTabsDrop() {
      this.handleChatSessionDrop();
    },
handleChatSessionDrop() {
      const session = this.chatSessions.find(item => item.id === this.dragOverChatSessionId);
      if (!session
        || !['before', 'after'].includes(this.dragOverChatSessionPosition)) {
        this.finishChatSessionDrag();
        return;
      }
      const sourceIndex = this.chatSessions.findIndex(item => item.id === this.draggedChatSessionId);
      const targetIndex = this.chatSessions.findIndex(item => item.id === session?.id);
      if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) {
        this.finishChatSessionDrag();
        return;
      }

      const [draggedSession] = this.chatSessions.splice(sourceIndex, 1);
      const nextTargetIndex = this.chatSessions.findIndex(item => item.id === session.id);
      const insertIndex = nextTargetIndex + (this.dragOverChatSessionPosition === 'after' ? 1 : 0);
      this.chatSessions.splice(insertIndex, 0, draggedSession);
      this.finishChatSessionDrag();
      this.scheduleProjectSave();
      this.$nextTick(() => this.updateChatSessionScrollState());
    },
finishChatSessionDrag() {
      this.draggedChatSessionId = '';
      this.dragOverChatSessionId = '';
      this.dragOverChatSessionPosition = '';
    },
handleChatSessionWheel(event) {
      const tabs = event.currentTarget;
      if (!tabs || tabs.scrollWidth <= tabs.clientWidth) return;
      const rawDelta = event.deltaY || event.deltaX;
      const normalizedDelta = event.deltaMode === 1
        ? rawDelta * 18
        : (event.deltaMode === 2 ? rawDelta * tabs.clientWidth : rawDelta);
      const delta = event.deltaMode === 2
        ? normalizedDelta
        : this.clamp(normalizedDelta, -60, 60);
      if (!delta) return;
      const maxScrollLeft = tabs.scrollWidth - tabs.clientWidth;
      const nextScrollLeft = this.clamp(tabs.scrollLeft + delta, 0, maxScrollLeft);
      event.preventDefault();
      if (Math.abs(tabs.scrollLeft - nextScrollLeft) < 0.5) return;
      if (tabs.chatSessionScrollFrame) {
        cancelAnimationFrame(tabs.chatSessionScrollFrame);
        tabs.chatSessionScrollFrame = null;
      }
      tabs.scrollLeft = nextScrollLeft;
      tabs.chatSessionScrollTarget = nextScrollLeft;
    },
updateChatSessionScrollState(event) {
      const tabs = event?.currentTarget || this.$refs.chatSessionTabs;
      if (!tabs) return;
      const maxScrollLeft = Math.max(0, tabs.scrollWidth - tabs.clientWidth);
      this.chatSessionCanScrollLeft = tabs.scrollLeft > 1;
      this.chatSessionCanScrollRight = tabs.scrollLeft < maxScrollLeft - 1;
      this.updateChatTabScrollbar(tabs);
    },
updateChatTabScrollbar(tabs = this.$refs.chatSessionTabs) {
      if (!tabs) return;
      const maxScrollLeft = Math.max(0, tabs.scrollWidth - tabs.clientWidth);
      const visible = maxScrollLeft > 0;
      if (this.chatTabScrollbar.visible !== visible) {
        this.chatTabScrollbar.visible = visible;
      }
      if (!maxScrollLeft) {
        return;
      }
      const thumb = this.$refs.chatTabScrollbarThumb;
      if (!thumb) return;
      const trackWidth = tabs.clientWidth + 8;
      const thumbWidth = Math.max(8, (tabs.clientWidth / tabs.scrollWidth) * trackWidth);
      const availableTrackWidth = trackWidth - thumbWidth;
      const thumbLeft = (tabs.scrollLeft / maxScrollLeft) * availableTrackWidth;
      thumb.style.width = `${thumbWidth}px`;
      thumb.style.transform = `translate3d(${thumbLeft}px, 0, 0)`;
    },
startChatTabScrollbarDrag(event) {
      const tabs = this.$refs.chatSessionTabs;
      if (!tabs || tabs.scrollWidth <= tabs.clientWidth) return;
      if (tabs.chatSessionScrollFrame) {
        cancelAnimationFrame(tabs.chatSessionScrollFrame);
        tabs.chatSessionScrollFrame = null;
      }
      tabs.chatSessionScrollTarget = tabs.scrollLeft;
      const trackWidth = tabs.clientWidth + 8;
      const thumbWidth = Math.max(8, (tabs.clientWidth / tabs.scrollWidth) * trackWidth);
      const availableTrackWidth = trackWidth - thumbWidth;
      if (availableTrackWidth <= 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      this.chatTabScrollbarDrag = {
        pointerId: event.pointerId,
        target: event.currentTarget,
        startX: event.clientX,
        startScrollLeft: tabs.scrollLeft,
        maxScrollLeft: tabs.scrollWidth - tabs.clientWidth,
        availableTrackWidth
      };
      window.addEventListener('pointermove', this.moveChatTabScrollbarDrag);
      window.addEventListener('pointerup', this.stopChatTabScrollbarDrag);
      window.addEventListener('pointercancel', this.stopChatTabScrollbarDrag);
    },
moveChatTabScrollbarDrag(event) {
      const drag = this.chatTabScrollbarDrag;
      const tabs = this.$refs.chatSessionTabs;
      if (!drag || !tabs || drag.pointerId !== event.pointerId) return;
      if (event.cancelable) event.preventDefault();
      const distance = event.clientX - drag.startX;
      tabs.scrollLeft = this.clamp(
        drag.startScrollLeft + ((distance / drag.availableTrackWidth) * drag.maxScrollLeft),
        0,
        drag.maxScrollLeft
      );
    },
stopChatTabScrollbarDrag(event) {
      const drag = this.chatTabScrollbarDrag;
      if (!drag || drag.pointerId !== event.pointerId) return;
      if (drag.target.hasPointerCapture(event.pointerId)) {
        drag.target.releasePointerCapture(event.pointerId);
      }
      this.chatTabScrollbarDrag = null;
      window.removeEventListener('pointermove', this.moveChatTabScrollbarDrag);
      window.removeEventListener('pointerup', this.stopChatTabScrollbarDrag);
      window.removeEventListener('pointercancel', this.stopChatTabScrollbarDrag);
    },
scrollActiveChatSessionIntoView(smooth = true) {
      const tabs = this.$refs.chatSessionTabs;
      const activeTab = tabs?.querySelector('.chat-session-tab-wrap.active');
      if (!tabs || !activeTab) return;
      const tabsRect = tabs.getBoundingClientRect();
      const tabRect = activeTab.getBoundingClientRect();
      let target = tabs.scrollLeft;
      if (tabRect.left < tabsRect.left) target += tabRect.left - tabsRect.left;
      else if (tabRect.right > tabsRect.right) target += tabRect.right - tabsRect.right;
      if (tabs.chatSessionScrollFrame) {
        cancelAnimationFrame(tabs.chatSessionScrollFrame);
        tabs.chatSessionScrollFrame = null;
      }
      tabs.chatSessionScrollTarget = target;
      tabs.scrollTo({ left: target, behavior: smooth ? 'smooth' : 'auto' });
      this.$nextTick(() => this.updateChatSessionScrollState());
    },
positionContextMenu(refName, anchorX, anchorY, xKey, yKey) {
      const ref = this.$refs[refName];
      const menu = Array.isArray(ref) ? ref[0] : ref;
      if (!menu) return;
      const rect = menu.getBoundingClientRect();
      this[xKey] = Math.max(8, Math.min(anchorX, window.innerWidth - rect.width - 8));
      this[yKey] = Math.max(8, Math.min(anchorY, window.innerHeight - rect.height - 8));
    },
openChatSessionContextMenu(event, session) {
      const menuWidth = 190;
      const menuHeight = 70;
      this.closeEditorTabContextMenu();
      this.closeExplorerContextMenu();
      this.closeAssistantFileContextMenu();
      this.chatSessionContextMenuId = session.id;
      this.chatSessionContextMenuX = Math.max(8, Math.min(event.clientX, window.innerWidth - menuWidth - 8));
      this.chatSessionContextMenuY = Math.max(8, Math.min(event.clientY, window.innerHeight - menuHeight - 8));
      this.chatSessionContextMenuOpen = true;
      this.$nextTick(() => {
        this.positionContextMenu('chatSessionContextMenu', event.clientX, event.clientY, 'chatSessionContextMenuX', 'chatSessionContextMenuY');
        this.$refs.chatSessionContextMenuButton?.focus();
      });
    },
handleChatSessionContextKeydown(event, session) {
      if (!(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      this.openChatSessionContextMenu({ clientX: rect.left + 8, clientY: rect.bottom }, session);
    },
closeChatSessionContextMenu() {
      this.chatSessionContextMenuOpen = false;
      this.chatSessionContextMenuId = '';
    },
handleChatSessionMenuKeydown(event) {
      if (event.key !== 'Escape' || !this.chatSessionContextMenuOpen) return;
      event.preventDefault();
      this.closeChatSessionContextMenu();
    },
startContextMenuChatRename() {
      const session = this.chatSessions.find(item => item.id === this.chatSessionContextMenuId);
      if (!session) return;
      this.startInlineRenameChat(session);
    },
deleteContextMenuChatSession() {
      const sessionId = this.chatSessionContextMenuId;
      if (!sessionId) return;
      this.closeChatSessionContextMenu();
      this.deleteChatSession(sessionId);
    },
startInlineRenameChat(session) {
      if (!session) return;
      this.switchChatSession(session.id);
      this.closeChatSessionContextMenu();
      this.inlineRenameChatSessionId = session.id;
      this.inlineRenameChatName = session.title;
      this.$nextTick(() => {
        const input = Array.isArray(this.$refs.inlineRenameChatInput)
          ? this.$refs.inlineRenameChatInput[0]
          : this.$refs.inlineRenameChatInput;
        if (input) {
          input.focus();
          input.select();
        }
      });
    },
commitInlineRenameChat(sessionId) {
      if (this.inlineRenameChatSessionId !== sessionId) return;
      const session = this.chatSessions.find(item => item.id === sessionId);
      const normalizedTitle = this.inlineRenameChatName.trim().replace(/\s+/g, ' ').slice(0, 50);
      if (session && normalizedTitle) {
        session.title = normalizedTitle;
        session.titleSource = 'manual';
        session.updatedAt = new Date().toISOString();
        this.scheduleProjectSave();
      }
      this.cancelInlineRenameChat();
      this.$nextTick(() => {
        this.scrollActiveChatSessionIntoView();
        this.updateChatSessionScrollState();
      });
    },
cancelInlineRenameChat() {
      this.inlineRenameChatSessionId = '';
      this.inlineRenameChatName = '';
    },
handleChatSessionRenameKeydown(event) {
      const target = event.target;
      if (!target || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable) return;
      const session = this.getActiveChatSession();
      if (!session) return;
      event.preventDefault();
      event.stopPropagation();
      this.startInlineRenameChat(session);
    },
async deleteChatSession(sessionId) {
      if (this.isChatSessionGenerating(sessionId)) return;
      const session = this.chatSessions.find(item => item.id === sessionId);
      if (!session) return;
      const isActive = session.id === this.activeChatSessionId;
      const messages = isActive ? this.chatMessages : session.messages;
      const prompt = isActive ? this.prompt : session.prompt;
      const attachedImages = isActive ? this.attachedImages : session.attachedImages;
      if (messages?.length || prompt?.trim() || attachedImages?.length || session.queuedRequests?.length) {
        const choice = await this.showConfirmDialog({
          title: '대화 삭제',
          message: `“${session.title}” 대화를 삭제하시겠습니까?`,
          buttons: [
            { label: '삭제', value: 'delete', primary: true },
            { label: '취소', value: 'cancel' }
          ]
        });
        if (choice !== 'delete') return;
      }
      const snapshot = this.getAiChangeSnapshot();
      if (snapshot?.sessionId === session.id) this.replaceAiChangeSnapshot(this.activeProjectId, null);
      session.messages.forEach(message => {
        this.deleteProjectStore('aiMessageDiffs', this.getAiMessageDiffRecordKey(this.activeProjectId, message.id))
          .catch(error => console.warn('AI 메시지 Diff 삭제 실패:', error));
      });
      const index = this.chatSessions.findIndex(item => item.id === session.id);
      this.chatSessions.splice(index, 1);
      if (!this.chatSessions.length) this.chatSessions.push(this.createChatSession());
      if (this.activeChatSessionId === session.id) {
        const nextSession = this.chatSessions[Math.min(index, this.chatSessions.length - 1)];
        this.activeChatSessionId = nextSession.id;
        this.loadChatSession(nextSession);
      }
      this.closeChatSessionContextMenu();
      this.scheduleProjectSave();
      this.$nextTick(() => {
        this.scrollActiveChatSessionIntoView();
        this.updateChatSessionScrollState();
      });
    },
appendLog(message) {
      const time = new Date().toLocaleTimeString();
      this.logs += `[${time}] ${message}\n`;
    },
formatChatTime() {
      return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    },
formatChatMessageTime(message) {
      const idTimestamp = Number.parseInt(String(message?.id || '').split('-')[0], 10);
      const createdAt = message?.createdAt
        ? new Date(message.createdAt)
        : new Date(idTimestamp);
      const isValidDate = !Number.isNaN(createdAt.getTime());
      const now = new Date();
      const isPreviousDate = isValidDate && (
        createdAt.getFullYear() !== now.getFullYear()
        || createdAt.getMonth() !== now.getMonth()
        || createdAt.getDate() !== now.getDate()
      );

      if (!isPreviousDate) return message?.time || '';

      const month = String(createdAt.getMonth() + 1).padStart(2, '0');
      const day = String(createdAt.getDate()).padStart(2, '0');
      return `${month}.${day} ${message?.time || ''}`.trim();
    },
escapeHtml(value) {
      return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    },
renderMarkdown(value, { previewImages = false, resolveProjectImage } = {}) {
      if (!window.marked || typeof window.marked.parse !== 'function') {
        return this.escapeHtml(value).replace(/\n/g, '<br>');
      }

      if (previewImages && !codingMarkdownPreviewParser && window.marked.Marked) {
        codingMarkdownPreviewParser = new window.marked.Marked({
          tokenizer: {
            link(source) {
              const match = /^!\[([^\]\\\r\n]*)\]\\\(((?:https\\?:\/\/)?[^\s()\\<>]+)\\?\)/i.exec(source);
              if (!match) return false;
              const [raw, text, destination] = match;
              return { type: 'image', raw, text, href: destination.replace('\\:', ':'), title: null,
                tokens: [{ type: 'text', raw: text, text }] };
            }
          }
        });
      }
      const parser = (previewImages && codingMarkdownPreviewParser) || window.marked;
      const template = document.createElement('template');
      template.innerHTML = parser.parse(String(value || ''), { gfm: true, breaks: true });

      const allowedTags = new Set([
        'A', 'BLOCKQUOTE', 'BR', 'CODE', 'DEL', 'EM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
        'HR', 'LI', 'OL', 'P', 'PRE', 'STRONG', 'TABLE', 'TBODY', 'TD', 'TH', 'THEAD', 'TR', 'UL'
      ]);
      if (previewImages) allowedTags.add('IMG');
      Array.from(template.content.querySelectorAll('*')).forEach(element => {
        if (!allowedTags.has(element.tagName)) {
          element.replaceWith(document.createTextNode(element.textContent || ''));
          return;
        }
        Array.from(element.attributes).forEach(attribute => {
          const isLinkAttribute = element.tagName === 'A' && ['href', 'title'].includes(attribute.name);
          const isImageWidth = attribute.name === 'width' && /^\d+$/.test(attribute.value)
            && Number.isSafeInteger(Number(attribute.value));
          const isImageAttribute = element.tagName === 'IMG' && (['src', 'alt', 'title'].includes(attribute.name) || isImageWidth);
          const isCodeClass = element.tagName === 'CODE' && attribute.name === 'class';
          if (!isLinkAttribute && !isImageAttribute && !isCodeClass) element.removeAttribute(attribute.name);
        });
      });

      const headingIds = new Map();
      template.content.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach(heading => {
        const baseId = String(heading.textContent || '')
          .trim()
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s_-]/gu, '')
          .replace(/\s+/g, '-');
        if (!baseId) return;

        const duplicateCount = headingIds.get(baseId) || 0;
        headingIds.set(baseId, duplicateCount + 1);
        heading.id = duplicateCount ? `${baseId}-${duplicateCount}` : baseId;
      });

      template.content.querySelectorAll('a').forEach(link => {
        const href = link.getAttribute('href') || '';
        if (href.startsWith('#')) return;
        if (!/^(https?:|mailto:)/i.test(href)) {
          link.removeAttribute('href');
          return;
        }
        link.setAttribute('target', '_blank');
        link.setAttribute('rel', 'noopener noreferrer');
      });

      template.content.querySelectorAll('img').forEach(image => {
        const source = image.getAttribute('src') || '';
        let url;
        try {
          if (/^https:\/\//i.test(source)) url = new URL(source);
        } catch (_) {}
        if (!url || url.username || url.password) {
          const local = resolveProjectImage?.(source);
          if (local) {
            image.removeAttribute('src');
            image.dataset.projectImage = local.path;
            image.dataset.projectImageVersion = local.version;
            return;
          }
          image.replaceWith(document.createTextNode(image.getAttribute('alt') || ''));
          return;
        }
        image.setAttribute('src', url.href);
        image.setAttribute('referrerpolicy', 'no-referrer');
        image.setAttribute('loading', 'lazy');
      });

      template.content.querySelectorAll('table').forEach(table => {
        const wrapper = document.createElement('div');
        wrapper.className = 'markdown-table-wrap';
        table.before(wrapper);
        wrapper.appendChild(table);
      });

      template.content.querySelectorAll('pre > code').forEach(code => {
        const pre = code.parentElement;
        const wrapper = document.createElement('div');
        wrapper.className = 'markdown-code-block';
        pre.before(wrapper);
        wrapper.appendChild(pre);

        const copyButton = document.createElement('button');
        copyButton.type = 'button';
        copyButton.className = 'code-copy-button';
        this.setCodeCopyButtonState(copyButton, 'idle');
        wrapper.appendChild(copyButton);

        const languageClass = Array.from(code.classList).find(className => className.startsWith('language-'));
        const label = document.createElement('div');
        label.className = 'code-label';
        if (languageClass) {
          const labelText = document.createElement('span');
          labelText.textContent = languageClass.slice('language-'.length);
          label.appendChild(labelText);
        }
        code.before(label);
      });

      return template.innerHTML;
    },
setCodeCopyButtonState(button, state) {
      const copied = state === 'copied';
      const failed = state === 'failed';
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('focusable', 'false');

      const paths = copied
        ? ['M5 12.5l4 4L19 6.5']
        : ['M8 8h10v11H8z', 'M6 16H5V5h10v1'];
      paths.forEach(pathData => {
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', pathData);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', 'currentColor');
        path.setAttribute('stroke-width', '1.5');
        path.setAttribute('stroke-linecap', 'round');
        path.setAttribute('stroke-linejoin', 'round');
        svg.appendChild(path);
      });

      button.replaceChildren(svg);
      button.classList.toggle('copied', copied);
      button.classList.toggle('failed', failed);
      const idleTitle = button.classList.contains('assistant-copy-button') ? '답변 복사' : '복사';
      button.title = copied ? '복사 완료' : (failed ? '복사 실패' : idleTitle);
      button.setAttribute('aria-label', button.title);
    },
async handleChatMessageClick(event) {
      const anchor = event.target.closest('a[href^="#"]');
      if (anchor && event.currentTarget.contains(anchor)) {
        event.preventDefault();
        const href = anchor.getAttribute('href') || '';
        let targetId = href.slice(1);
        try {
          targetId = decodeURIComponent(targetId);
        } catch (error) {
          // 인코딩되지 않은 앵커는 원문 그대로 찾는다.
        }
        const target = Array.from(event.currentTarget.querySelectorAll('h1, h2, h3, h4, h5, h6'))
          .find(heading => heading.id === targetId);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }

      const button = event.target.closest('.code-copy-button');
      if (!button || !event.currentTarget.contains(button)) return;
      const code = button.closest('.markdown-code-block')?.querySelector('pre > code');
      if (!code) return;

      try {
        const text = code.textContent || '';
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(text);
        } else {
          const textarea = document.createElement('textarea');
          textarea.value = text;
          textarea.style.position = 'fixed';
          textarea.style.opacity = '0';
          document.body.appendChild(textarea);
          textarea.select();
          const copied = document.execCommand('copy');
          textarea.remove();
          if (!copied) throw new Error('복사 명령을 실행하지 못했습니다.');
        }

        this.setCodeCopyButtonState(button, 'copied');
        this.scheduleCodeCopyButtonReset(button);
      } catch (error) {
        this.setCodeCopyButtonState(button, 'failed');
        this.scheduleCodeCopyButtonReset(button);
      }
    },
scheduleCodeCopyButtonReset(button) {
      clearTimeout(button.copyResetTimer);
      button.copyResetTimer = setTimeout(() => {
        this.setCodeCopyButtonState(button, 'idle');
      }, 1500);
    },
async copyAssistantMessage(message, event) {
      const button = event.currentTarget;
      const text = String(message?.content || '');
      try {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(text);
        } else {
          const textarea = document.createElement('textarea');
          textarea.value = text;
          textarea.style.position = 'fixed';
          textarea.style.opacity = '0';
          document.body.appendChild(textarea);
          textarea.select();
          const copied = document.execCommand('copy');
          textarea.remove();
          if (!copied) throw new Error('복사 명령을 실행하지 못했습니다.');
        }
        this.setCodeCopyButtonState(button, 'copied');
      } catch (error) {
        this.setCodeCopyButtonState(button, 'failed');
      }

      clearTimeout(button.copyResetTimer);
      button.copyResetTimer = setTimeout(() => this.setCodeCopyButtonState(button, 'idle'), 1500);
    },
isAssistantMessageComplete(message) {
      const task = Object.values(this.generationTasks).find(item => item.responseMessageId === message?.id);
      return !task || task.completed;
    },
renderChatMessage(message) {
      if (!message || message.role !== 'assistant') {
        return this.escapeHtml(message ? message.content : '').replace(/\n/g, '<br>');
      }
      return this.renderMarkdown(this.sanitizeAssistantMessage(message.content));
    },
sanitizeAssistantMessage(content) {
      return String(content || '').replace(
        /^[ \t]*(?:<p>[ \t]*)?\[Recorded application state:[^\r\n]*\](?:[ \t]*<\/p>)?[ \t]*$/gim,
        ''
      ).trim();
    },
serializeChatMessage(message) {
      const serialized = {
        id: message.id,
        role: message.role,
        content: message.content,
        time: message.time,
        createdAt: message.createdAt
      };
      if (message.status) serialized.status = message.status;
      if (message.modelName) serialized.modelName = message.modelName;
      if (message.apiModelId) serialized.apiModelId = message.apiModelId;
      if (message.applicationStatus) serialized.applicationStatus = message.applicationStatus;
      if (message.terminalCheckpoint === true) serialized.terminalCheckpoint = true;
      if (message.imagePreviews?.length) {
        serialized.imagePreviews = message.imagePreviews
          .filter(image => typeof image?.id === 'string' && image.id)
          .map(image => ({ id: image.id, name: image.name, ...(image.imageModel ? {imageModel: image.imageModel} : {}) }));
      }
      if (message.systemNotice?.content) {
        serialized.systemNotice = {
          title: String(message.systemNotice.title || '안내'),
          content: String(message.systemNotice.content)
        };
        if (['status', 'warning'].includes(message.systemNotice.tone)) serialized.systemNotice.tone = message.systemNotice.tone;
      }
      if (message.aiChangeRevertedAt) serialized.aiChangeRevertedAt = message.aiChangeRevertedAt;
      if (Array.isArray(message.changedFiles) && message.changedFiles.length) {
        serialized.changedFiles = this.getAiMessageChangeMetadata(message.changedFiles);
      }
      return serialized;
    },
isLongUserMessage(message) {
      if (!message || message.role !== 'user') return false;
      const content = String(message.content || '');
      return content.length > USER_MESSAGE_COLLAPSE_MAX_CHARS
        || content.split(/\r?\n/).length > USER_MESSAGE_COLLAPSE_MAX_LINES;
    },
isUserMessageExpanded(message) {
      return !!this.expandedUserMessages[message.id];
    },
toggleUserMessage(message, event) {
      if (!this.isLongUserMessage(message)) return;
      const isExpanded = this.isUserMessageExpanded(message);
      if (isExpanded) {
        const messageContent = event?.currentTarget?.closest('.chat-message')?.querySelector('.message-bubble-content');
        if (messageContent) messageContent.scrollTop = 0;
      }
      this.expandedUserMessages[message.id] = !isExpanded;
    },
addChatMessage(role, content, { modelName = '', apiModelId = '', imagePreviews } = {}) {
      const now = new Date();
      const message = {
        id: `${now.getTime()}-${Math.random().toString(16).slice(2)}`,
        role,
        content,
        modelName,
        apiModelId,
        ...(imagePreviews?.length ? { imagePreviews } : {}),
        status: role === 'assistant' ? 'pending' : 'completed',
        time: this.formatChatTime(),
        createdAt: now.toISOString()
      };
      this.chatMessages.push(message);
      this.scrollChatToBottom();
      return message.id;
    },
updateChatMessage(id, content) {
      const message = this.chatMessages.find(item => item.id === id);
      if (!message) return;
      message.content = content;
      this.scrollChatToBottom();
    },
scrollChatToBottom() {
      this.$nextTick(() => {
        const history = this.$refs.chatHistory;
        if (history) history.scrollTop = history.scrollHeight;
      });
    }
  }
};
