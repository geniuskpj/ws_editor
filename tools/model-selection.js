// [AI_CODING_01][MINSEUNGJUN] shell/model-selection: existing state and behavior.
window.BackendCodingModules['shell-model-selection'] = {
  data() {
    return {
api: null,
modelList: [],
selectedModel: null,
operationMode: 'auto',
operationModeDropdownOpen: false,
operationModeActiveIndex: 0,
operationModeOptions: [
        { value: 'auto', label: '자동', icon: '✦', description: '명시적인 수정 요청일 때만 파일을 변경합니다.' },
        { value: 'ask', label: '질문', icon: '?', description: '설명과 분석만 하고 파일은 변경하지 않습니다.' },
        { value: 'edit', label: '수정', icon: '✎', description: '요청에 따라 파일을 생성하거나 변경합니다.' }
      ],
apiDefaultModelId: null,
modelDropdownOpen: false,
chatbotList: [],
botSwitchPending: false,
chat_bot_id: typeof chat_bot_id !== 'undefined' ? chat_bot_id : ''
    };
  },
  computed: {
selectedOperationModeOption() {
      return this.operationModeOptions.find(option => option.value === this.operationMode)
        || this.operationModeOptions[0];
    },
selectedModelId() {
      return this.selectedModel ? this.selectedModel.model : '';
    },
selectedModelName() {
      return this.selectedModel ? this.selectedModel.model_name : '모델 선택';
    },
selectedModelImage() {
      return this.selectedModel ? this.selectedModel.image : '';
    }
  },
  watch: {
operationMode: 'scheduleProjectSave'
  },
  methods: {
selectModel(model) {
      this.selectedModel = model;
      this.modelDropdownOpen = false;
    },
toggleOperationModeDropdown() {
      if (this.operationModeDropdownOpen) {
        this.closeOperationModeDropdown();
        return;
      }
      this.openOperationModeDropdown();
    },
openOperationModeDropdown(direction = 0) {
      const selectedIndex = Math.max(
        0,
        this.operationModeOptions.findIndex(option => option.value === this.operationMode)
      );
      this.operationModeActiveIndex = direction
        ? (selectedIndex + direction + this.operationModeOptions.length) % this.operationModeOptions.length
        : selectedIndex;
      this.operationModeDropdownOpen = true;
      this.modelDropdownOpen = false;
      this.$nextTick(() => this.$refs.operationModeOptions?.[this.operationModeActiveIndex]?.focus());
    },
closeOperationModeDropdown(restoreFocus = false) {
      this.operationModeDropdownOpen = false;
      if (restoreFocus) this.$nextTick(() => this.$refs.operationModeTrigger?.focus());
    },
selectOperationMode(mode, restoreFocus = true) {
      if (!this.operationModeOptions.some(option => option.value === mode)) return;
      const session = this.getActiveChatSession();
      if (session) {
        session.operationMode = mode;
        session.updatedAt = new Date().toISOString();
      }
      this.operationMode = mode;
      this.operationModeActiveIndex = this.operationModeOptions.findIndex(option => option.value === mode);
      this.closeOperationModeDropdown(restoreFocus);
    },
cycleOperationMode() {
      const currentIndex = Math.max(
        0,
        this.operationModeOptions.findIndex(option => option.value === this.operationMode)
      );
      const nextOption = this.operationModeOptions[(currentIndex + 1) % this.operationModeOptions.length];
      this.selectOperationMode(nextOption.value, false);
    },
handleOperationModeOptionKeydown(event, index) {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        this.selectOperationMode(this.operationModeOptions[index].value);
        return;
      }
      if (event.key === 'Tab') {
        this.closeOperationModeDropdown();
        return;
      }
      let nextIndex = index;
      if (event.key === 'ArrowDown') nextIndex = (index + 1) % this.operationModeOptions.length;
      else if (event.key === 'ArrowUp') nextIndex = (index - 1 + this.operationModeOptions.length) % this.operationModeOptions.length;
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = this.operationModeOptions.length - 1;
      else return;
      event.preventDefault();
      this.operationModeActiveIndex = nextIndex;
      this.$nextTick(() => this.$refs.operationModeOptions?.[nextIndex]?.focus());
    },
closeModelDropdown() {
      this.modelDropdownOpen = false;
      this.operationModeDropdownOpen = false;
      this.closeEditorTabContextMenu();
      this.closeChatSessionContextMenu();
      this.closeExplorerContextMenu();
      this.closeProjectContextMenu();
      this.closeAssistantFileContextMenu();
      this.projectDropdownOpen = false;
    },
handleContextMenuCapture(event) {
      if (this.$refs.projectDropdown?.contains(event.target)
        || this.$refs.projectContextMenu?.contains(event.target)) return;
      this.closeModelDropdown();
    },
handleContextMenuScroll() {
      if (!(
        this.editorTabContextMenuOpen
        || this.chatSessionContextMenuOpen
        || this.explorerContextMenuOpen
        || this.projectContextMenuOpen
        || this.assistantFileContextMenuOpen
      )) return;
      this.closeEditorTabContextMenu();
      this.closeChatSessionContextMenu();
      this.closeExplorerContextMenu();
      this.closeProjectContextMenu();
      this.closeAssistantFileContextMenu();
    },
async setChatbot() {
      const nextBotId = this.chat_bot_id;
      const currentBotId = this.storageChatbotId || (typeof chat_bot_id !== 'undefined' ? chat_bot_id : '');
      this.chat_bot_id = currentBotId;
      if (!nextBotId || String(nextBotId) === String(currentBotId) || typeof Cookies === 'undefined'
          || this.botSwitchPending || this.projectSwitchInProgress || this.projectFolderStage || this.confirmDialogOpen || this.runtimeBusy || this.terminalBusy
          || this.runtimeRestoreInProgress) return;
      const projectId = this.activeProjectId;
      const epoch = this.runtimeEpoch;
      let disconnecting = false;
      this.botSwitchPending = true;
      try {
        if (this.terminalId || ['preparing', 'starting', 'running'].includes(this.runtimeState)) {
          const choice = await this.showConfirmDialog({
            title: '봇을 변경하시겠습니까?',
            message: '봇을 변경하면 현재 로컬 프로그램과의 연결이 종료되며, 실행 중인 터미널과 미리보기 서버도 종료됩니다.',
            buttons: [
              { label: '봇 변경', value: 'switch', primary: true },
              { label: '취소', value: 'cancel' }
            ]
          });
          if (choice !== 'switch') return;
        }
        if (projectId !== this.activeProjectId || epoch !== this.runtimeEpoch || this.runtimeBusy || this.terminalBusy) return;
        if (this.runtimeSession || this.runtimePairRequest || this.runtimeLaunchWaiting) {
          disconnecting = true;
          this.runtimeBusy = true;
          if (!await this.disconnectRuntime({ requireSuccess: true })) return;
        }
        if (projectId !== this.activeProjectId) return;
        Cookies.set('chat_bot', nextBotId, { expires: 1 });
        window.location.reload();
      } catch (error) {
        this.runtimeError = '실행 종료를 확인하지 못해 봇을 변경하지 않았습니다. 다시 시도하세요.';
        this.showBackendToast?.(this.runtimeError);
      } finally {
        if (disconnecting && epoch === this.runtimeEpoch) this.runtimeBusy = false;
        this.botSwitchPending = false;
      }
    },
async loadChatbotList() {
      try {
        if (typeof axios === 'undefined') return;
        const response = await this.api.getChatbotList();
        if (response && response.data && response.data.data) {
          this.chatbotList = response.data.data;
        }
      } catch (error) {
        this.appendLog(`AI봇 목록 로드 실패: ${error.message}`);
      }
    },
async loadModelsFromAPI() {
      try {
        const rawList = typeof window !== 'undefined' ? window.modelList : null;
        if (rawList && Array.isArray(rawList)) {
          const hiddenModelIds = new Set(['llama-4-scout', 'hcx-005', 'hcx-007', 'exaone-k', 'nemotron-3.5-lightning']);
          this.modelList = rawList
            .filter(item => item.type === 'Y'
              && item.disp === 'Y'
              && item.disa !== 'Y'
              && !hiddenModelIds.has(String(item.ai_id || '').toLowerCase()))
            .map(item => ({
              model: item.ai_id,
              model_name: item.name,
              image: item.image
            }));
        }
        if (!this.modelList.length) {
          this.modelList = [{ model: 'claude-haiku-4-5', model_name: '앤쓰로픽 클로드 하이쿠 4.5', image: './images/klg.png' }];
        }

        // 기본 모델: 앤쓰로픽 클로드 하이쿠 4.5 우선, 없으면 채팅과 동일하게 get_ai_model.php 기본값 사용
        let apiDefaultModelId = null;
        if (typeof axios !== 'undefined' && typeof user_id !== 'undefined' && typeof chat_bot_id !== 'undefined') {
          try {
            const response = await this.api.getDefaultModel(chat_bot_id, user_id);
            apiDefaultModelId = response?.data?.data?.model || null;
            this.apiDefaultModelId = apiDefaultModelId;
          } catch (e) {
            // API 실패 시 apiDefaultModelId 없이 진행
          }
        }
        this.selectedModel = getBackendDefaultModel(this.modelList, apiDefaultModelId);
      } catch (error) {
        this.appendLog(`Model load failed: ${error.message}`);
      }
    }
  }
};
