// [AI_CODING_01][MINSEUNGJUN] ai/generation: existing state and behavior.
window.BackendCodingModules['ai-generation'] = {
  data() {
    return {
isGenerating: false,
generationTasks: {},
generationSequence: 0,
pendingProjectFolderRequest: null
    };
  },
  computed: {

  },
  watch: {

  },
  methods: {
    hasPreviewMigrations(framework) {
      const pattern = framework === 'laravel' ? /^database\/migrations\/[^/]+\.php$/i
        : /(?:^|\/)migrations\/(?!__init__\.py$)[^/]+\.py$/i;
      return this.files?.some(file => !file.isFolder && pattern.test(file.path)) === true;
    },
canContinueProjectFolderRequest(messageId) {
      const pending = this.pendingProjectFolderRequest;
      return !!pending && pending.responseMessageId === messageId
        && pending.projectId === this.activeProjectId && pending.sessionId === this.activeChatSessionId
        && !this.projectFolderStage && !this.isChatSessionGenerating(pending.sessionId);
    },
continueProjectFolderRequest(messageId) {
      if (!this.canContinueProjectFolderRequest(messageId)) return;
      const pending = this.pendingProjectFolderRequest;
      return this.generate(pending.request, this.getActiveChatSession(), pending);
    },
buildProjectGenerationPrompt(prompt) {
      if (this.language !== 'java') return prompt;
      const context = [];
      if (['8', '17', '21'].includes(this.javaVersion)) {
        context.push(`목표 Java 버전: ${this.javaVersion}`,
          '이는 프로젝트 목표 버전이며 PC의 JDK 설치 상태나 설치 지시가 아닙니다. 현재 프로젝트 파일이나 사용자의 버전 변경 요청에 다른 버전이 명시되어 있으면 그 근거를 우선하세요.');
      }
      const buildFiles = this.files
        .filter(file => !file.isFolder && !file.isBinary && !this.isIgnoredProjectPath(file.path))
        .map(file => this.normalizeProjectPath(file.path));
      for (const [tool, pattern] of [['Maven', /(^|\/)pom\.xml$/], ['Gradle', /(^|\/)build\.gradle(?:\.kts)?$/]]) {
        const paths = [...new Set(buildFiles.filter(path => pattern.test(path)))].sort();
        if (paths.length) context.push(`현재 프로젝트에서 확인된 ${tool} 빌드 파일(${paths.length}개): ${JSON.stringify(paths.slice(0, 10))}${paths.length > 10 ? ' (최대 10개 경로 표시)' : ''}`);
      }
      if (context.some(line => line.startsWith('현재 프로젝트에서 확인된'))) {
        context.push('빌드 도구는 현재 확인된 파일 경로를 기준으로 표시했습니다. 파일 본문이 제공되지 않았다면 설정 내용은 미확인입니다. 여러 빌드 파일이 있으면 대상 모듈과 현재 설정을 확인하고, 기존 빌드 도구를 임의로 전환하거나 JDK·빌드 도구를 설치하지 마세요. 목록에 없는 도구가 없다고 단정하지 마세요.');
      }
      return context.length ? `${prompt}\n\n[프로젝트 환경 참고]\n${context.join('\n')}` : prompt;
    },
createUsageRequestId() {
      if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, character => {
        const random = Math.floor(Math.random() * 16);
        const value = character === 'x' ? random : ((random & 0x3) | 0x8);
        return value.toString(16);
      });
    },
createUsageContext(sessionId, requestId, title = null, userContent = null) {
      const config = window.BackendCodingConfig || {};
      return {
        chatbot_id: this.chat_bot_id || (typeof chat_bot_id !== 'undefined' ? chat_bot_id : ''),
        session_id: sessionId,
        request_id: requestId,
        mb_id: config.userId || null,
        mb_name: config.userName || null,
        db_name: config.dbName || '',
        title,
        user_content: userContent,
        auth_token: config.usageToken || ''
      };
    },
isGenerationContentChunk(chunk) {
      return BACKEND_GENERATION_CONTENT_CHUNK_TYPES.has(chunk?.type);
    },
getStreamContentIdleMs() {
      return Number(this.streamContentIdleMs) > 0
        ? Number(this.streamContentIdleMs)
        : BACKEND_STREAM_CONTENT_IDLE_MS;
    },
createGenerationIdleError(code) {
      const error = new Error(code === 'LLM_IDLE' ? BACKEND_LLM_IDLE_MESSAGE : BACKEND_NETWORK_IDLE_MESSAGE);
      error.name = 'GenerationIdleError';
      error.code = code;
      return error;
    },
isRetryableIdleGenerationError(error, task) {
      if (task.hadContentChunk || task.controller.signal.aborted) return false;
      if (error.code === 'NETWORK_IDLE' || error.code === 'LLM_IDLE') return true;
      return error.name === 'TypeError' && /fetch|network/i.test(error.message || '');
    },
startIdleWatchdog({ timeoutMs, signal, onIdle }) {
      let timer = null;
      const stop = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };
      const touch = () => {
        stop();
        if (signal?.aborted) return;
        timer = setTimeout(() => {
          timer = null;
          onIdle();
        }, timeoutMs);
      };
      if (signal) signal.addEventListener('abort', stop, { once: true });
      touch();
      return { touch, stop };
    },
async runGenerationAttempt(task, payload, generationSession) {
      const attemptController = new AbortController();
      const abortAttempt = () => {
        if (!attemptController.signal.aborted) attemptController.abort();
      };
      const onUserAbort = () => abortAttempt();
      task.controller.signal.addEventListener('abort', onUserAbort);
      const contentWatchdog = this.startIdleWatchdog({
        timeoutMs: this.getStreamContentIdleMs(),
        signal: attemptController.signal,
        onIdle: () => {
          if (task.controller.signal.aborted || task.abortReason) return;
          task.abortReason = 'llm_idle';
          abortAttempt();
        }
      });
      const generatedImages = [];
      try {
        const directoryAccess = window.BackendCodingDirectoryAccess;
        const root = this.directoryHandle;
        let gitConnection = null;
        if (!task.projectFilesUnavailable && this.prepareGenerationGit) {
          try { gitConnection = await this.prepareGenerationGit(task, attemptController.signal, directoryAccess, payload.usage_context); }
          catch (error) { this.appendLog('[AI Git] ' + error.message); }
        }
        if (gitConnection) task.gitProjectKey = gitConnection.controller.projectKey;
        let terminalGrant;
        if (task.allowsFileChanges && root && directoryAccess?.prepareTerminal
            && /^(gpt-4o|gpt-4\.1|gpt-5|gpt-6|o1|o3)/i.test(payload.model || '')) {
          try {
            terminalGrant = await directoryAccess.prepareTerminal(root);
          } catch (error) {
            this.appendLog(`[${generationSession.title}] AI 터미널 연결 준비 실패: ${error.message}`);
          }
        }
        if (attemptController.signal.aborted) throw new DOMException('생성이 중단됐습니다.', 'AbortError');
        const webTerminal = !directoryAccess?.prepareTerminal && task.allowsFileChanges && root
          && window.BackendCodingConfig?.webTerminal === true && payload.usage_context;
        const request = { ...payload, ...(terminalGrant ? { terminal_grant: terminalGrant } : {}),
          ...(webTerminal ? { web_terminal_project_id: task.projectId } : {}),
          ...gitConnection?.requestFields };
        for await (const chunk of this.streamGenerationWithPreviewLogs(
          task, payload, request, generationSession, attemptController.signal, contentWatchdog
        )) {
          if (chunk.type === 'heartbeat') continue;
          if (chunk.type === 'model_info') {
            if (typeof chunk.model_id === 'string' && chunk.model_id) {
              task.apiModelId = chunk.model_id;
              this.setSessionMessageApiModel(task.sessionId, task.responseMessageId, task.apiModelId);
            }
            continue;
          }
          if (chunk.type === 'agent_progress' || chunk.type === 'image_progress' || chunk.type === 'generated_image') {
            task.hadContentChunk = true;
            contentWatchdog.touch();
            if (chunk.type === 'image_progress') this.setGenerationStatus(task.sessionId, '이미지 도구를 호출하고 있습니다.');
            if (chunk.type === 'generated_image' && generatedImages.length < 4
                && typeof chunk.data === 'string' && chunk.data.length <= 16 * 1024 * 1024) {
              const png = chunk.mime_type === 'image/png' && /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(chunk.data);
              const jpeg = chunk.mime_type === 'image/jpeg' && /^\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(chunk.data);
              if (png || jpeg) {
                const number = generatedImages.length + 1;
                generatedImages.push({
                  id: 'generated-' + task.responseMessageId + '-' + number,
                  name: 'generated-image-' + number + (png ? '.png' : '.jpg'),
                  imageModel: typeof chunk.image_model === 'string' ? chunk.image_model : '',
                  src: 'data:' + chunk.mime_type + ';base64,' + chunk.data
                });
              }
            }
            continue;
          }
          if (this.isGenerationContentChunk(chunk)) {
            task.hadContentChunk = true;
            contentWatchdog.touch();
          }
          if (!task.allowsFileChanges && ['file', 'delete_file', 'move_file'].includes(chunk.type)) {
            this.appendLog(`[${generationSession.title}] 질문 모드에서 파일 변경 응답을 차단했습니다.`);
            continue;
          }
          if (chunk.type === 'file') {
            const cleanPath = this.normalizeProjectPath(chunk.path);
            task.fileChanges[cleanPath] = { type: 'file', content: chunk.content || '' };
            this.setGenerationStatus(task.sessionId, `${cleanPath} 파일 변경을 준비하고 있습니다.`);
            this.updateSessionChatMessage(task.sessionId, task.responseMessageId, `${cleanPath} 파일 변경을 준비했습니다.`);
            this.appendLog(`[${generationSession.title}] 파일 변경 준비: ${cleanPath}`);
          } else if (chunk.type === 'delete_file') {
          const cleanPath = this.normalizeProjectPath(chunk.path);
          task.fileChanges[cleanPath] = { type: 'delete_file' };
          this.setGenerationStatus(task.sessionId, `${cleanPath} 파일 삭제를 준비했습니다.`);
          this.updateSessionChatMessage(task.sessionId, task.responseMessageId, `${cleanPath} 파일 삭제를 준비했습니다.`);
          this.appendLog(`[${generationSession.title}] 파일 삭제 준비: ${cleanPath}`);
        } else if (chunk.type === 'move_file') {
          const fromPath = this.normalizeProjectPath(chunk.from_path);
          const toPath = this.normalizeProjectPath(chunk.to_path);
          if (fromPath && toPath && fromPath !== toPath) {
            task.fileChanges[toPath] = { type: 'move_file', fromPath };
            this.setGenerationStatus(task.sessionId, `${fromPath} 파일 이동을 준비하고 있습니다.`);
            this.updateSessionChatMessage(task.sessionId, task.responseMessageId, `${fromPath} → ${toPath} 파일 이동을 준비했습니다.`);
            this.appendLog(`[${generationSession.title}] 파일 이동 준비: ${fromPath} → ${toPath}`);
          }
        } else if (chunk.type === 'message') {
          task.summary = chunk.content || '';
          generationSession.summary = task.summary;
          if (task.sessionId === this.activeChatSessionId) this.summary = task.summary;
          this.updateSessionChatMessage(task.sessionId, task.responseMessageId, task.summary || '변경 내용을 정리하고 있습니다.');
        } else if (chunk.type === 'notice') {
          if (chunk.code === 'PREVIEW_REVIEW' || chunk.code === 'PREVIEW_REVIEW_FAILED') {
            this.appendLog('[미리보기] ' + chunk.message);
            this.setGenerationStatus(task.sessionId, chunk.message);
          }
          if (chunk.code !== 'PREVIEW_REVIEW') this.setSessionMessageNotice(task.sessionId, task.responseMessageId, chunk);
        } else if (chunk.type === 'token_usage') {
          this.recordGenerationTokens(task, generationSession, chunk);
        } else if (chunk.type === 'client_action' && chunk.action === 'git_tool') {
          if (!gitConnection) throw new Error('Git 도구 연결이 없습니다.');
          task.hadContentChunk = true;
          task.gitActionSeen = true;
          contentWatchdog.stop();
          try {
            await this.handleGenerationGitTool(task, generationSession, gitConnection, chunk, attemptController.signal);
          } finally { contentWatchdog.touch(); }
        } else if (chunk.type === 'client_action' && chunk.action === 'terminal_run') {
          if (!terminalGrant && !webTerminal) throw new Error('AI 터미널 연결이 없습니다.');
          task.terminalActionSeen = true;
          task.hadContentChunk = true;
          contentWatchdog.stop();
          try {
            await this.handleGenerationTerminalCommand(task, generationSession, root, terminalGrant,
              chunk, attemptController.signal, directoryAccess, webTerminal);
          } finally {
            contentWatchdog.touch();
          }
        } else if (chunk.type === 'client_action' && chunk.action === 'terminal_finished' && (terminalGrant || webTerminal)) {
          if (chunk.status === 'declined') task.previewDeclined = true;
          const status = { finished: '실행 완료', timed_out: '시간 초과로 중지', declined: '사용자가 실행 건너뜀',
            unavailable: '실행 환경을 사용할 수 없음' }[chunk.status] || '실행 종료';
          const exitCode = Number.isInteger(chunk.exit_code) ? ' · 종료 코드 ' + chunk.exit_code : '';
          this.appendLog('[AI 터미널] ' + status + exitCode);
          this.setGenerationStatus(task.sessionId, '명령 결과를 확인하고 있습니다.');
          contentWatchdog.touch();
        } else if (chunk.type === 'client_action' && chunk.action === 'project_request_folder') {
          if (!task.projectFolderAction) continue;
          task.folderToolRequested = true;
          contentWatchdog.touch();
        } else if (chunk.type === 'client_action' && ['preview_start', 'preview_stop', 'preview_restart'].includes(chunk.action)) {
          if (!task.previewAction) {
            task.previewAction = chunk.action;
          }
          this.appendLog('[미리보기] 모델의 도구 요청을 받았습니다. 파일 반영과 저장 완료를 기다립니다.');
        } else if (chunk.type === 'complete') {
          const conflicts = task.allowsFileChanges && Object.keys(task.fileChanges).length
            ? await this.applyGenerationFileChanges(task) : [];
          task.appliedChangeCount += task.terminalAppliedChanges || 0;
          if (conflicts.length) {
            const error = new Error(`다른 대화 또는 사용자의 변경과 충돌한 파일: ${conflicts.join(', ')}`);
            error.code = 'FILE_CONFLICT';
            error.conflicts = conflicts;
            throw error;
          }
          if (task.aiDiffSavePromise) await task.aiDiffSavePromise;
          const appliedChangeCount = task.appliedChangeCount || 0;
          task.completed = true;
          this.setSessionMessageState(task.sessionId, task.responseMessageId, 'completed',
            appliedChangeCount ? 'applied' : 'not_applied');
          if (generatedImages.length) {
            this.setSessionMessageImages(task.sessionId, task.responseMessageId, generatedImages);
          }
          const pullReview = task.gitPullReview;
          this.setGenerationStatus(task.sessionId, pullReview ? 'Pull 충돌 해결 대기' : '생성이 완료되었습니다.');
          const responseText = pullReview
            ? [task.summary, pullReview.message].filter(Boolean).join('\n\n')
            : task.summary || (generatedImages.length ? '이미지를 생성했습니다.' : chunk.message || '생성이 완료되었습니다.');
          this.updateSessionChatMessage(
            task.sessionId,
            task.responseMessageId,
            responseText
          );
          await this.saveProjectState();
          this.appendLog(`[${generationSession.title}] ${chunk.message || '생성이 완료되었습니다.'}`);
        } else if (chunk.type === 'error') {
          const error = new Error(chunk.message || 'Unknown backend generation error');
          error.code = chunk.code;
          throw error;
        }
        }
        if (!task.completed) throw new Error('완료된 생성 응답을 받지 못했습니다.');
      } catch (error) {
        if (task.controller.signal.aborted && !task.abortReason) throw error;
        if (task.abortReason === 'llm_idle' || error.code === 'LLM_IDLE') {
          throw this.createGenerationIdleError('LLM_IDLE');
        }
        if (error.code === 'NETWORK_IDLE' || task.abortReason === 'network') {
          throw this.createGenerationIdleError('NETWORK_IDLE');
        }
        throw error;
      } finally {
        if (task.gitPullReview) this.presentGitAgentPullReview(task);
        if (task.gitMutationSeen && typeof window.dispatchEvent === 'function') {
          window.dispatchEvent(new CustomEvent('backend-git-agent-result', { detail: { projectKey: task.gitProjectKey } }));
          task.gitMutationSeen = false;
        }
        contentWatchdog.stop();
        abortAttempt();
        task.controller.signal.removeEventListener('abort', onUserAbort);
      }
    },
recordGenerationTokens(task, generationSession, chunk) {
      const tokens = chunk.tokens || chunk;
      task.tokenUsage.input += Number(tokens.input_tokens || 0);
      task.tokenUsage.output += Number(tokens.output_tokens || 0);
      task.tokenUsage.cash += Number(tokens.cached_tokens || 0);
      task.tokenUsage.total += Number(tokens.total_tokens || 0);
      this.appendLog(`[${generationSession.title}] Tokens: input ${tokens.input_tokens || 0}, output ${tokens.output_tokens || 0}`);
    },
async *streamGenerationWithPreviewLogs(task, payload, request, generationSession, signal, watchdog) {
      let readLogs = false;
      let completed = false;
      for await (const chunk of this.api.generateBackendCode(request, signal)) {
        if (chunk.type === 'client_action' && chunk.action === 'preview_read_logs') {
          if (!request.preview_log_read || readLogs) throw new Error('실행 로그 요청이 올바르지 않습니다.');
          readLogs = true;
          task.hadContentChunk = true;
          watchdog.touch();
        } else if (readLogs && chunk.type === 'complete') {
          completed = true;
        } else {
          yield chunk;
        }
      }
      if (!completed) return;

      task.fileChanges = {};
      task.previewAction = '';
      task.summary = '';
      const assertCurrent = () => {
        signal.throwIfAborted();
        if (task.projectId !== this.activeProjectId || task.directoryHandle !== this.directoryHandle
            || this.localConnectionLost) throw new Error('프로젝트 연결이 변경되어 실행 로그 조회를 중단했습니다.');
      };
      assertCurrent();
      this.setGenerationStatus(task.sessionId, '현재 미리보기 실행 로그를 확인하고 있습니다.');
      const observation = await this.readCurrentPreviewLogs(task);
      assertCurrent();
      const {local_preview, local_java_preview, preview_log_read, ...context} = payload;
      const followup = {
        ...context,
        preview_log_observation: observation,
        usage_context: this.createUsageContext(task.sessionId, this.createUsageRequestId(),
          generationSession.title, payload.usage_context?.user_content || payload.prompt)
      };
      watchdog.touch();
      for await (const chunk of this.api.generateBackendCode(followup, signal)) {
        assertCurrent();
        if (chunk.type === 'client_action') throw new Error('실행 로그 후속 응답에서는 도구를 호출할 수 없습니다.');
        yield chunk;
      }
    },
async handleGenerationTerminalCommand(task, session, root, grant, chunk, signal, directoryAccess, webUsage = null) {
      const assertCurrent = () => {
        if (signal.aborted) throw new DOMException('생성이 중단됐습니다.', 'AbortError');
        if (task.projectId !== this.activeProjectId || task.sessionId !== this.activeChatSessionId
            || root !== this.directoryHandle || this.localConnectionLost
            || this.localPermissionStatus !== 'granted') {
          throw new Error('현재 프로젝트와 대화에서 터미널 실행을 승인해주세요.');
        }
      };
      assertCurrent();
      if (Object.keys(task.fileChanges).length) {
        const conflicts = await this.applyGenerationFileChanges(task);
        if (conflicts.length) throw new Error('파일 충돌로 AI 터미널 실행을 중단했습니다: ' + conflicts.join(', '));
        if (task.aiDiffSavePromise) await task.aiDiffSavePromise;
        if (task.appliedChangeCount) {
          // Keep a separate change record for files applied before this command.
          this.setSessionMessageState(task.sessionId, task.responseMessageId, 'completed', 'applied', true);
          this.updateSessionChatMessage(task.sessionId, task.responseMessageId,
            task.summary || 'AI 터미널 실행 전 파일 변경을 적용했습니다.');
          task.responseMessageId = this.addGenerationMessage(session, 'assistant',
            'AI 터미널 실행을 준비하고 있습니다.', { modelName: task.modelName, apiModelId: task.apiModelId });
          task.terminalAppliedChanges = (task.terminalAppliedChanges || 0) + task.appliedChangeCount;
          task.appliedChangeCount = 0;
          task.summary = '';
          task.aiDiffSavePromise = null;
        }
        task.fileChanges = {};
      }

      while (this.localSyncInProgress) {
        assertCurrent();
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (!await this.syncLocalFolder(true, false, { loadedOnly: true, checkCurrent: assertCurrent })) {
        throw new Error('프로젝트 파일을 로컬 폴더에 저장하지 못해 AI 터미널을 실행하지 않았습니다.');
      }
      assertCurrent();
      task.baseFiles = this.getLoadedCodeFileContents();
      this.setGenerationStatus(task.sessionId, 'AI 터미널 실행 승인을 기다리고 있습니다.');
      if (webUsage) {
        const result = await this.runWebTerminalCommand(root, chunk, signal, assertCurrent);
        const {user_content, ...usage_context} = webUsage;
        await this.api.answerWebTerminal({project_id: task.projectId, usage_context, ticket: chunk.ticket, result}, signal);
        return;
      }
      const approved = window.confirm(
        '현재 프로젝트에서 아래 PowerShell 명령을 실행할까요? 실행 출력은 선택한 AI 모델에 전달됩니다.\n\n'
        + chunk.command
      );
      assertCurrent();
      await directoryAccess.answerTerminal(root, grant, chunk.ticket, approved);
      if (approved) {
        this.appendLog('[AI 터미널] PowerShell 명령을 실행하고 있습니다.');
        this.setGenerationStatus(task.sessionId, 'AI 터미널 명령을 실행하고 있습니다.');
      }
    },
async runWebTerminalCommand(root, chunk, signal, assertCurrent) {
      let connection, proofName, started = false, finished = false;
      try {
        if (typeof chunk.ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(chunk.ticket)
            || typeof chunk.command !== 'string' || chunk.command.length > 1200) {
          throw new Error('올바른 AI 터미널 호출이 필요합니다.');
        }
        if (!this.runtimeSession) {
          const installed = await this.runtimeRequest('/info').catch(() => null);
          assertCurrent();
          const settings = {...this.captureRuntimeSettings(), automatic: false};
          if (installed) {
            if (!installed.capabilities?.includes('ai-terminal')) throw new Error('AI 터미널을 지원하는 최신 연결 프로그램이 필요합니다.');
            await this.connectRuntime(settings);
          } else {
            const consent = await this.showConfirmDialog({
              title: 'AI 터미널 연결',
              message: 'PC 연결 프로그램에서 아래 명령을 확인하고 승인할 수 있습니다.\n\n' + chunk.command,
              buttons: [
                {label: '연결 프로그램 열기', value: 'open', primary: true, action: () => {
                  assertCurrent();
                  window.location.href = `aiprocmd://connect?origin=${encodeURIComponent(this.runtimeOrigin)}&port=${this.runtimeBridgePort}`;
                  return true;
                }},
                {label: '취소', value: 'cancel'}
              ],
              cancelValue: 'cancel'
            });
            if (consent !== true) return {status: 'declined'};
            assertCurrent();
            await this.waitForInstalledRuntime(settings, true);
          }
        }
        assertCurrent();
        connection = this.runtimeConnection();
        if (!connection.session || connection.projectId !== this.activeProjectId) {
          throw new Error(this.runtimeError || '현재 프로젝트의 PC 연결을 확인해주세요.');
        }
        const info = await this.runtimeRequest('/info', {}, connection);
        assertCurrent();
        if (!info.capabilities?.includes('ai-terminal')) throw new Error('AI 터미널을 지원하는 최신 연결 프로그램이 필요합니다.');
        const proof = window.crypto.randomUUID().replace(/-/g, '');
        const name = `.aipro-pair-${proof}.json`;
        const file = await root.getFileHandle(name, {create: true});
        proofName = name;
        const writer = await file.createWritable();
        try {
          await writer.write(JSON.stringify({session: connection.session, projectId: connection.projectId, ticket: chunk.ticket}));
          await writer.close();
        } catch (error) {
          await writer.abort().catch(() => {});
          throw error;
        }
        assertCurrent();
        started = true;
        await this.runtimeRequest('/terminal/agent-start', {ticket: chunk.ticket, proof, command: chunk.command}, connection);
        this.appendLog('[AI 터미널] PC 연결 프로그램에서 실행할 명령을 승인해주세요.');
        const deadline = Date.now() + 150000;
        while (Date.now() < deadline) {
          assertCurrent();
          const response = await this.runtimeRequest('/terminal/agent-status', {ticket: chunk.ticket}, connection);
          if (response.state === 'complete' && response.result) {
            finished = true;
            return response.result;
          }
          if (response.state === 'running') this.setGenerationStatus(this.activeChatSessionId, 'AI 터미널 명령을 실행하고 있습니다.');
          await new Promise(resolve => setTimeout(resolve, 500));
        }
        return {status: 'timed_out'};
      } catch (error) {
        if (signal.aborted) throw error;
        return {status: 'unavailable', message: String(error.message).slice(0, 1000)};
      } finally {
        if (started && !finished) void this.runtimeRequest('/terminal/agent-cancel', {ticket: chunk.ticket}, connection).catch(() => {});
        if (proofName) await root.removeEntry(proofName).catch(() => {});
      }
    },
async generate(queuedRequest = null, targetSession = null, folderResume = null) {
      let generationSession = targetSession || this.getActiveChatSession();
      if (!generationSession || this.projectFolderStage || this.projectSwitchInProgress
          || this.isChatSessionGenerating(generationSession.id)) return;
      const draftPrompt = queuedRequest ? queuedRequest.prompt : this.prompt;
      const draftImages = queuedRequest ? queuedRequest.attachedImages : this.attachedImages;
      const modelId = (queuedRequest ? queuedRequest.model : this.selectedModelId) || undefined;
      const modelName = (queuedRequest
        ? queuedRequest.modelName || this.modelList?.find(model => model.model === modelId)?.model_name
        : this.selectedModel?.model_name) || '';
      if (!draftPrompt.trim() && !draftImages.length) return;
      const requestPrompt = draftPrompt.trim() || '첨부한 파일을 주요 참고 자료로 사용하여 코드를 업데이트해 주세요.';
      const requestedOperationMode = queuedRequest?.operationMode || generationSession.operationMode || this.operationMode;
      const hasConnectedFolder = () => !!this.directoryHandle && !this.localConnectionLost && this.localPermissionStatus === 'granted';
      if (folderResume) {
        if (this.pendingProjectFolderRequest !== folderResume
            || !this.canContinueProjectFolderRequest(folderResume.responseMessageId)) return;
        if (!this.activeProjectId) {
          const projectName = this.getNextDefaultProjectName();
          const options = { projectName, projectSlug: this.createProjectSlug(projectName), language: '', framework: '' };
          if (!await this.createLinkedProject(options, () => [], generationSession)) return;
          generationSession = this.getActiveChatSession();
        } else if (!hasConnectedFolder() && !await this.restoreDirectoryConnection(true)) {
          return;
        }
        if (!hasConnectedFolder()) return;
      }
      this.pendingProjectFolderRequest = null;
      const canUseProjectFiles = !!this.activeProjectId && hasConnectedFolder();
      const projectFolderAction = !canUseProjectFiles && requestedOperationMode !== 'ask'
        ? this.activeProjectId ? 'reconnect' : 'create' : null;
      const previousPreview = this.generatedPreview;
      if (previousPreview?.projectId === this.activeProjectId && previousPreview.state === 'retry' && previousPreview.pairingEnded) {
        this.generatedPreview = null;
      }
      const sessionId = generationSession.id;
      const usageRequestId = this.createUsageRequestId();
      const history = folderResume?.history || this.getConversationHistory(generationSession);
      const conversationPairs = folderResume?.conversationPairs || this.getConversationPairs(generationSession);
      const imagePreviews = this.getChatAttachmentPreviews(draftImages);
      const requestMessageId = folderResume?.requestMessageId
        || this.addGenerationMessage(generationSession, 'user', requestPrompt, { imagePreviews });
      const responseMessageId = folderResume?.responseMessageId
        || this.addGenerationMessage(generationSession, 'assistant', '요청을 분석하고 있습니다.', { modelName });
      if (folderResume) {
        this.setSessionMessageState(sessionId, responseMessageId, 'pending', 'not_applied');
        this.updateSessionChatMessage(sessionId, responseMessageId, '요청을 분석하고 있습니다.');
      }
      if (sessionId === this.activeChatSessionId) this.syncActiveChatSession();
      this.saveActiveFile();

      const generationController = new AbortController();
      const controller = typeof Vue !== 'undefined' && Vue.markRaw
        ? Vue.markRaw(generationController)
        : generationController;
      const requestAttachments = this.getRequestAttachments(requestPrompt, draftImages);
      let references = this.getPromptReferences(requestPrompt);
      const resolvedOperationMode = canUseProjectFiles ? this.resolveOperationMode(requestPrompt, requestedOperationMode) : 'ask';
      const dbName = window.BackendCodingConfig ? window.BackendCodingConfig.dbName : undefined;
      let projectFiles = [];
      const projectPrompt = canUseProjectFiles ? this.buildProjectGenerationPrompt(requestPrompt) : requestPrompt;
      const payload = {
        prompt: projectPrompt,
        operation_mode: resolvedOperationMode,
        history,
        references,
        language: this.language,
        framework: this.framework,
        files: [],
        active_file: canUseProjectFiles && this.activeFile ? this.activePath : '',
        model: modelId,
        db_name: dbName,
        images: this.getRequestImages(draftImages),
        image_output: true,
        attachments: requestAttachments
      };
      if (projectFolderAction) payload.project_folder_action = projectFolderAction;
      if (canUseProjectFiles) payload.preview_log_read = true;
      if (this.requestGeneratedPreview && resolvedOperationMode !== 'ask') {
        payload.local_preview = true;
      }
      const diagnostic = this.runtimePreviewDiagnostic;
      if (diagnostic?.projectId === this.activeProjectId && /미리보기|시작 경로|페이지|런타임|preview/i.test(requestPrompt)) {
        payload.prompt += '\n\n[실행기가 확인한 미리보기 상태]\n' + JSON.stringify(diagnostic.facts);
      }
      payload.usage_context = this.createUsageContext(
        sessionId,
        usageRequestId,
        generationSession.title || null,
        requestPrompt
      );
      void this.generateConversationTitle(
        generationSession,
        requestPrompt,
        payload.db_name,
        this.createUsageContext(
          sessionId,
          this.createUsageRequestId(),
          generationSession.title || null,
          requestPrompt
        )
      );
      const task = {
        sessionId,
        projectId: this.activeProjectId,
        directoryHandle: this.directoryHandle,
        projectFilesUnavailable: !canUseProjectFiles,
        projectFolderAction,
        existingMigrationFrameworks: [],
        allowsFileChanges: resolvedOperationMode !== 'ask',
        conversationPairs,
        history,
        order: ++this.generationSequence,
        controller,
        requestMessageId,
        responseMessageId,
        modelName,
        apiModelId: '',
        statusText: '생성 중입니다.',
        summary: '',
        baseFiles: {},
        fileChanges: {},
        completed: false,
        hadContentChunk: false,
        abortReason: '',
        tokenUsage: { input: 0, output: 0, cash: 0, total: 0 },
        appliedChangeCount: 0
      };
      this.generationTasks[sessionId] = task;
      this.isGenerating = true;
      if (sessionId === this.activeChatSessionId) this.statusText = task.statusText;
      if (!queuedRequest) {
        generationSession.prompt = '';
        generationSession.attachedImages = [];
        this.prompt = '';
        this.attachedImages = [];
        this.attachmentUndoHistory = [];
        this.attachmentRedoHistory = [];
      }
      if (imagePreviews.length && task.projectId) this.saveProjectState({ skipActiveFile: true });
      generationSession.summary = '';
      if (sessionId === this.activeChatSessionId) this.summary = '';
      this.appendLog(`[${generationSession.title}] 요청: ${requestPrompt}`);
      this.appendLog(`[${generationSession.title}] 이전 완료 대화 ${history.length / 2}턴을 함께 전달합니다.`);
      const truncatedAttachmentCount = requestAttachments.filter(file => file.truncated).length;
      if (truncatedAttachmentCount) {
        this.appendLog(`[${generationSession.title}] 큰 텍스트 첨부 ${truncatedAttachmentCount}개의 관련 구간만 전달했습니다.`);
      }
      this.$nextTick(() => this.adjustPromptBoxHeight());

      try {
        const assertProject = this.createLocalProjectGuard();
        await this.prepareConversationSummary(generationSession, task, payload);
        if (canUseProjectFiles) {
          try {
            await this.ensureLocalProjectInventory({ signal: task.controller.signal });
            assertProject();
            references = this.getPromptReferences(requestPrompt);
            payload.references = references;
            await this.ensurePromptReferenceDirectoriesLoaded(references);
            assertProject();
            const referenceAttachments = await this.preparePromptReferenceAttachments(
              references, payload.images.length + requestAttachments.length, task.controller.signal
            );
            payload.images.push(...this.getRequestImages(referenceAttachments));
            const referencePreviews = this.getChatAttachmentPreviews(referenceAttachments);
            if (referencePreviews.length) {
              this.setSessionMessageImages(sessionId, requestMessageId, [...imagePreviews, ...referencePreviews]);
              this.saveProjectState({ skipActiveFile: true });
            }
            task.existingMigrationFrameworks = ['laravel', 'django'].filter(framework => this.hasPreviewMigrations(framework));
            projectFiles = this.getCodeFiles();
            task.baseFiles = this.getLoadedCodeFileContents(projectFiles);
            const preparedContext = await this.prepareProjectContext(
              requestPrompt,
              references,
              projectFiles,
              task.controller.signal,
              true,
              task
            );
            this.applyPreparedProjectContext(payload, preparedContext);
            task.baseFiles = this.getLoadedCodeFileContents();
            const contextMode = preparedContext.planned ? '서버 계획' : '로컬 선별';
            this.appendLog(`대형 프로젝트 AI 요청(${contextMode}): 전문 후보 ${payload.files.length.toLocaleString()}개 / 전체 ${projectFiles.length.toLocaleString()}개입니다. 서버에서 모델별 토큰 예산에 맞춰 전문을 최종 선별하고 나머지는 토큰 범위 내 프로젝트 인덱스로 전달합니다.`);
          } catch (error) {
            if (error?.name !== 'NoModificationAllowedError' || task.controller.signal.aborted) throw error;
            const message = 'PC 프로젝트 파일에 접근하지 못했습니다. 폴더나 파일의 접근 상태를 확인한 뒤 다시 요청해주세요.';
            if (resolvedOperationMode === 'edit' || references.length) throw new Error(message, { cause: error });
            task.projectFilesUnavailable = true;
            task.allowsFileChanges = false;
            task.baseFiles = {};
            task.cachePaths = [];
            payload.prompt = requestPrompt + '\n\n프로젝트 파일과 Git 상태를 확인할 수 없습니다. 실제 파일이나 Git 변경 없이 질문에만 답해주세요.';
            payload.operation_mode = 'ask';
            payload.active_file = '';
            delete payload.local_preview;
            this.setSessionMessageNotice(sessionId, responseMessageId, {
              title: '프로젝트 파일 접근',
              content: message + ' 이 응답은 프로젝트 파일 없이 질문 모드로 진행합니다.',
              tone: 'warning'
            });
          }
        }
        if (!payload.images.length) {
          const reference = await this.getChatImageReference?.(generationSession, task.projectId, requestPrompt, requestMessageId);
          task.controller.signal.throwIfAborted();
          assertProject();
          if (reference) payload.reference_image = reference;
        }
        let retryCount = 0;
        let contextRetryCount = 0;
        let idleRetryCount = 0;
        while (true) {
          try {
            task.previewAction = '';
            await this.runGenerationAttempt(task, payload, generationSession);
            break;
          } catch (error) {
            if (task.terminalActionSeen || task.gitActionSeen) throw error;
            const isContextError = !!payload.context_id && [409, 410].includes(error.status);
            if (isContextError && contextRetryCount < 1) {
              contextRetryCount += 1;
              await this.waitForEarlierGenerationTasks(task);
              this.saveActiveFile();
              const latestProjectFiles = this.getCodeFiles();
              const refreshedContext = await this.prepareProjectContext(
                payload.prompt,
                payload.references,
                latestProjectFiles,
                task.controller.signal,
                true,
                task
              );
              this.applyPreparedProjectContext(payload, refreshedContext);
              task.baseFiles = this.getLoadedCodeFileContents();
              task.fileChanges = {};
              task.summary = '';
              task.completed = false;
              this.appendLog(`[${generationSession.title}] 프로젝트 변경을 감지해 컨텍스트를 다시 계획했습니다.`);
              continue;
            }
            if (this.isRetryableIdleGenerationError(error, task) && idleRetryCount < 1) {
              idleRetryCount += 1;
              task.abortReason = '';
              task.hadContentChunk = false;
              task.fileChanges = {};
              task.summary = '';
              task.completed = false;
              this.setGenerationStatus(sessionId, '연결이 원활하지 않아 다시 시도하고 있습니다.');
              this.updateSessionChatMessage(sessionId, responseMessageId, '연결이 원활하지 않아 다시 시도하고 있습니다.');
              this.appendLog(`[${generationSession.title}] 응답 없음으로 생성 요청을 한 번 다시 시도합니다.`);
              continue;
            }
            const isPatchValidationError = task.allowsFileChanges
              && (error.code === 'FILE_FORMAT_INVALID'
                || /패치를 안전하게 적용하지 못했습니다|search 코드가 \d+곳에서 발견되었습니다/.test(error.message || ''));
            const isFileConflict = task.allowsFileChanges && error.code === 'FILE_CONFLICT';
            if ((!isPatchValidationError && !isFileConflict) || retryCount >= 1) throw error;
            retryCount += 1;
            const retryStatus = isFileConflict
              ? '파일 충돌로 변경 전체를 보류하고 최신 코드로 다시 시도합니다.'
              : '패치 형식 또는 검증 오류로 전체 파일 방식으로 다시 시도합니다.';
            const retryMessage = isFileConflict
              ? '파일 충돌이 있어 변경 전체를 적용하지 않고 최신 코드 기준으로 다시 시도하고 있습니다.'
              : 'AI 패치 형식 또는 검증에 문제가 있어 변경 파일 전체를 다시 생성하고 있습니다.';
            this.setGenerationStatus(sessionId, retryStatus);
            this.updateSessionChatMessage(sessionId, responseMessageId, retryMessage);
            const retryReason = isFileConflict ? `파일 충돌: ${error.conflicts.join(', ')}` : '패치 검증 실패';
            this.appendLog(`[${generationSession.title}] ${retryReason}로 최신 코드 재시도 대기`);
            await this.waitForEarlierGenerationTasks(task);
            this.saveActiveFile();
            payload.prompt = `${projectPrompt}\n\n[자동 재시도 지침]`;
            const latestProjectFiles = this.getCodeFiles();
            const retryContext = await this.prepareProjectContext(
              payload.prompt,
              payload.references,
              latestProjectFiles,
              task.controller.signal,
              true,
              task
            );
            this.applyPreparedProjectContext(payload, retryContext);
            task.baseFiles = this.getLoadedCodeFileContents();
            task.fileChanges = {};
            task.previewAction = '';
            task.summary = '';
            task.completed = false;
            generationSession.summary = '';
            if (sessionId === this.activeChatSessionId) this.summary = '';
            this.setGenerationStatus(sessionId, '최신 코드 기준으로 전체 파일을 다시 생성하고 있습니다.');
            this.appendLog(`[${generationSession.title}] 최신 프로젝트 파일로 전체 파일 방식 자동 재시도`);
          }
        }
      } catch (error) {
        if (task.completed) {
          task.failed = true;
          this.appendLog(`[${generationSession.title}] 생성 완료 후 저장 처리 오류: ${error.message}`);
          return;
        }
        this.setSessionMessageState(sessionId, task.responseMessageId,
          error.name === 'AbortError' ? 'aborted' : 'failed');
        if (error.name === 'AbortError') {
          this.setGenerationStatus(sessionId, '생성이 중단되었습니다.');
          this.updateSessionChatMessage(sessionId, task.responseMessageId, '요청을 중단했습니다.');
          this.appendLog(`[${generationSession.title}] 사용자가 생성을 중단했습니다.`);
        } else if (error.code === 'NETWORK_IDLE' || error.code === 'LLM_IDLE') {
          this.setGenerationStatus(sessionId, '생성을 중단했습니다.');
          this.updateSessionChatMessage(sessionId, task.responseMessageId, error.message);
          this.appendLog(`[${generationSession.title}] ${error.message}`);
        } else if (error.code === 'FILE_CONFLICT') {
          const conflictList = error.conflicts.map(path => `- ${path}`).join('\n');
          this.setGenerationStatus(sessionId, '파일 충돌로 변경 전체를 적용하지 않았습니다.');
          this.updateSessionChatMessage(
            sessionId,
            responseMessageId,
            `최신 코드로 다시 시도했지만 파일 충돌이 발생하여 이 요청의 변경을 모두 적용하지 않았습니다.\n\n${conflictList}`
          );
          this.appendLog(`[${generationSession.title}] 재시도 후 충돌로 전체 미적용: ${error.conflicts.join(', ')}`);
        } else {
          this.setGenerationStatus(sessionId, '오류가 발생했습니다.');
          this.updateSessionChatMessage(sessionId, task.responseMessageId, `오류가 발생했습니다.\n${error.message}`);
          this.appendLog(`[${generationSession.title}] 생성 오류: ${error.message}`);
        }
      } finally {
        if (!this.language || !this.framework) this.inferImportedProjectType(this.files, true);
        this.enforceLocalFileCache();
        try {
          if (task.projectId && !await this.saveProjectState()) task.failed = true;
        } catch (error) {
          task.failed = true;
          this.appendLog(`[${generationSession.title}] 상태 저장 실패: ${error.message}`);
        }
        delete this.generationTasks[sessionId];
        this.isGenerating = Object.keys(this.generationTasks).length > 0;
        if (task.folderToolRequested && task.completed && !task.failed && !task.controller.signal.aborted
            && task.projectId === this.activeProjectId && sessionId === this.activeChatSessionId) {
          this.pendingProjectFolderRequest = { projectId: task.projectId, sessionId, requestMessageId, responseMessageId, history, conversationPairs,
            request: { prompt: draftPrompt, attachedImages: draftImages, model: modelId, modelName, operationMode: requestedOperationMode } };
        }
        setTimeout(() => {
          if (!this.generationTasks[sessionId] && sessionId === this.activeChatSessionId) this.statusText = '';
        }, 1200);
        const queuedRequests = this.getQueuedRequests(generationSession);
        const mayPreview = !queuedRequests.length && task.allowsFileChanges && task.completed && !task.failed
          && !task.controller.signal.aborted && task.projectId === this.activeProjectId
          && task.directoryHandle === this.directoryHandle
          && sessionId === this.activeChatSessionId && !this.isGenerating;
        if (mayPreview && task.previewAction && !task.previewDeclined) {
          const chat = {
            sessionId, messageId: task.responseMessageId, model: payload.model, dbName: payload.db_name,
            useDiskSources: !task.appliedChangeCount && !task.terminalActionSeen && !task.gitActionSeen
          };
          if (task.previewAction === 'preview_start') {
            this.appendLog('[미리보기] 파일 반영과 저장이 완료되어 로컬 실행을 요청합니다.');
            const initializePreviewSqlite = ['laravel', 'django'].includes(this.framework) && task.appliedChangeCount > 0
              && !task.existingMigrationFrameworks.includes(this.framework) && this.hasPreviewMigrations(this.framework);
            await this.requestGeneratedPreview?.({ chat, ...(initializePreviewSqlite ? { initializePreviewSqlite } : {}) });
          } else if (['preview_stop', 'preview_restart'].includes(task.previewAction)) {
            const canContinue = () => !task.controller.signal.aborted && task.projectId === this.activeProjectId
              && task.directoryHandle === this.directoryHandle && sessionId === this.activeChatSessionId;
            const result = await this.controlRuntimePreview?.(task.previewAction === 'preview_stop' ? 'stop' : 'restart', chat, canContinue);
            if (result && canContinue() && (task.previewAction === 'preview_stop' || !result.ok)) {
              this.setSessionMessageNotice(sessionId, task.responseMessageId, {
                title: '미리보기', content: result.message, tone: result.ok ? 'status' : 'warning'
              });
            }
          }
        }
        if (queuedRequests.length) {
          if (task.completed && !task.failed && !task.folderToolRequested && !task.controller.signal.aborted
            && queuedRequests[0].status === 'queued'
            && task.projectId === this.activeProjectId) {
            await this.runQueuedRequest(generationSession);
          } else {
            queuedRequests.forEach(request => { request.status = 'paused'; });
            this.scheduleProjectSave();
          }
        }
      }
    },
async explainPreviewFailure(preview, facts) {
      const chat = preview.chat;
      const current = () => this.activeProjectId === preview.projectId && this.generatedPreview === preview
        && this.chatSessions.some(session => session.id === chat.sessionId);
      if (!current()) return;
      const diagnosisKey = preview.diagnosedFailure;
      const explanations = {
        production_profile: '운영 프로필이 선택되어 실행을 멈췄습니다. 프로젝트의 개발용 프로필을 선택하고 다시 실행하세요.',
        profile_required: '실행할 프로필을 하나로 확정하지 못했습니다. 실행 설정에서 프로젝트에 맞는 프로필을 선택하세요.',
        database_config_unknown: '선택한 프로필의 DB 설정을 확인할 수 없습니다. 프로젝트의 활성 프로필과 DB 설정을 확인하세요.',
        database_unreachable: '프로젝트에 필요한 DB 포트에 연결할 수 없습니다. DB의 실행 상태와 포트를 확인하세요.',
        database_start_failed: '등록된 DB를 시작하지 못했습니다. 로컬 DB의 시작 상태를 확인하세요.',
        database_initialization_failed: '새 SQLite DB를 준비하지 못해 미리보기를 중단했습니다. 실행 로그에서 DB 설정이나 마이그레이션 오류를 확인하세요.',
        invalid_preview_path: '시작 경로가 현재 배포 경로와 일치하는지 실행 설정에서 확인하세요.',
        page_http_error: '서버가 시작 주소를 정상 페이지로 응답하지 않았습니다. 배포 경로와 실제 시작 URL을 확인하세요.',
        external_redirect: '시작 주소가 다른 서버로 이동합니다. 같은 개발 서버에서 제공하는 시작 페이지를 확인하세요.',
        readiness_timeout: '시작 페이지의 정상 응답을 기다리다 시간이 초과됐습니다. 서버 실행 로그와 시작 URL을 확인하세요.',
        server_exited: '미리보기 준비 전에 서버가 종료됐습니다. 실행 로그에서 첫 오류를 확인하세요.',
        preparation_failed: '빌드 또는 실행 환경 준비 과정에서 중단됐습니다. 실행 로그에서 첫 오류를 확인하세요.',
        folder_permission: '프로젝트 폴더에 접근할 수 없습니다. 연결된 폴더 권한을 확인하세요.',
        local_sync_conflict: '로컬과 편집기의 파일 변경이 충돌해 저장을 보류했습니다. 충돌을 해결한 뒤 미리보기를 계속하세요.',
        local_sync_busy: '프로젝트 저장 또는 Git 작업이 진행 중입니다. 작업이 끝난 뒤 미리보기를 계속하세요.',
        local_save_failed: '로컬 저장 단계에서 실패해 미리보기 실행을 시작하지 못했습니다. 저장 오류를 해결한 뒤 다시 시도하세요.',
        local_sync_limit: '프로젝트 동기화 범위가 저장 한도를 초과했습니다. 빌드 결과처럼 저장할 필요가 없는 경로를 동기화 제외 설정에서 확인하세요.',
        connector_update: '현재 작업을 지원하는 로컬 연결 프로그램으로 업데이트한 뒤 다시 시도하세요.',
        execution_failed: '실행기의 상세 실패 유형을 확인할 수 없습니다. 실행 설정과 실행 로그에서 첫 오류를 확인하세요.'
      };
      const fallback = explanations[facts.code] || explanations.execution_failed;
      const notice = content => this.setSessionMessageNotice(chat.sessionId, chat.messageId, { title: '미리보기 진단', content });
      notice(fallback);
      if (!this.api?.generateBackendCode || !chat.model) return;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      try {
        let answer = '';
        let completed = false;
        const payload = {
          prompt: '아래 실행기 관측값을 근거로 미리보기 원인과 다음 조치를 간단한 한국어로 안내하세요. 관측되지 않은 원인이나 정확한 시작 주소를 추측하지 마세요. 파일 변경과 명령 실행을 요청하지 마세요.\n'
            + JSON.stringify({ facts, guidance: fallback }),
          operation_mode: 'ask', language: facts.language, model: chat.model, db_name: chat.dbName,
          usage_context: this.createUsageContext(chat.sessionId, this.createUsageRequestId(), null, '미리보기 진단')
        };
        for await (const chunk of this.api.generateBackendCode(payload, controller.signal)) {
          if (!current() || preview.diagnosedFailure !== diagnosisKey) {
            controller.abort();
            return;
          }
          if (chunk.type === 'message' && typeof chunk.content === 'string') answer = chunk.content.trim().slice(0, 1600);
          if (chunk.type === 'error') return;
          if (chunk.type === 'complete') completed = true;
        }
        if (completed && answer && current() && preview.diagnosedFailure === diagnosisKey) notice(answer);
      } catch (_) {
        // The connector's explanation remains available if the model cannot answer.
      } finally {
        clearTimeout(timer);
      }
    },
stopGeneration() {
      const task = this.generationTasks[this.activeChatSessionId];
      if (!task) return;
      task.controller.abort();
    }
  }
};
