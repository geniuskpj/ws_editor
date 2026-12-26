// [AI_CODING_01][MINSEUNGJUN] chat/chat-composer: existing state and behavior.
const promptReferencePattern = /(^|\s)@([^\s@]+)/g;

window.BackendCodingModules['chat-chat-composer'] = {
  data() {
    return {
prompt: '',
promptHistory: null,
starterPromptIndex: 0,
starterPromptRotationTimer: null,
starterPromptHovered: false,
starterPromptFocused: false,
promptMentionOpen: false,
promptMentionQuery: '',
promptMentionStart: -1,
promptMentionCursor: -1,
promptMentionActiveIndex: 0,
attachedImages: [],
promptReferenceThumbnails: Object.create(null),
chatImageSources: Object.create(null),
chatImageLoadVersion: 0,
chatImagePreview: null,
attachmentUndoHistory: [],
attachmentRedoHistory: [],
isImageDragging: false,
isProjectReferenceDragging: false,
imageDragDepth: 0,
maxAttachedImages: 5,
maxTextFileSize: BACKEND_ATTACHMENT_MAX_FILE_SIZE,
maxImageLongSide: 1600,
imageQuality: 0.85
    };
  },
  computed: {
    showStarterPrompt() {
      // Older saved records lack the creation method. Keep samples off for those existing projects.
      if (this.activeProjectId && this.projectOrigin !== 'created') return false;
      return !this.projectFolderStage && !this.projectSwitchInProgress
        && !this.chatMessages.length && !this.prompt.trim() && !this.attachedImages.length
        && !this.isActiveChatGenerating() && !this.getActiveChatSession()?.queuedRequests?.length;
    },
    starterPrompts() {
      const language = (this.activeProjectId && { java: 'Java로', php: 'PHP로', python: 'Python으로' }[this.language]) || 'Python으로';
      const samples = [
        { id: 'sales', icon: '📊', label: '엑셀 매출·주문 분석 만들기',
          request: '쇼핑몰 매출·주문 분석 프로그램', statistics: '매출, 판매량, 상품별 순위, 월별 성장률' },
        { id: 'attendance', icon: '🕒', label: '직원 근태·근무시간 분석 만들기',
          request: '직원 근태·근무시간 분석 프로그램', statistics: '출근율, 지각 횟수, 월별 근무시간' },
        { id: 'budget', icon: '💰', label: '개인 가계부 만들기',
          request: '개인 가계부 프로그램', statistics: '월별 지출, 카테고리별 소비, 예산 대비 지출' },
        { id: 'workout', icon: '💪', label: '헬스 운동 기록 만들기',
          request: '헬스 운동 기록 분석 프로그램', statistics: '운동량, 중량 변화, 운동 빈도' },
        { id: 'tasks', icon: '📋', label: '프로젝트 업무 관리 만들기',
          request: '프로젝트 업무 관리 프로그램', statistics: '작업 완료율, 담당자별 업무량, 지연 건수' }
      ];
      return samples.map(sample => ({
        id: sample.id,
        icon: sample.icon,
        label: `${language} ${sample.label}`,
        prompt: `${language} ${sample.request} 하나 만들어줘.\n`
          + `${sample.statistics}에 대한 통계를 보여줘.\n`
          + '만들어서 로컬에서 실행하고 미리보기까지 띄워줘.\n\n'
          + '더미 데이터는 넣지 말아줘. 엑셀 업로드와 화면에서 직접 등록할 수 있는 입력 폼을 모두 만들어줘.\n'
          + '두 방식으로 등록한 데이터를 같은 DB에 저장하고, 실제 저장된 데이터를 기준으로 통계를 보여줘.'
      }));
    },
    starterPrompt() {
      return this.starterPrompts[this.starterPromptIndex % this.starterPrompts.length];
    },
    promptReferenceImages() {
      return this.getImageReferences(this.getPromptReferences(this.prompt, this.fileIndex));
    },
    promptReferencePreviewSelection() {
      const { activeProjectId: projectId, activeChatSessionId: sessionId, directoryHandle: root } = this;
      const canRead = !!projectId && !!root && !this.localConnectionLost && this.localPermissionStatus === 'granted';
      const slots = Math.max(0, this.maxAttachedImages - this.attachedImages.length);
      const images = canRead ? this.promptReferenceImages.slice(0, slots).map(image => {
        const file = this.fileIndex.get(image.path);
        return { ...image, version: this.localBinarySnapshot?.[image.path] || file?.sourceSignature || file?.lastModified };
      }) : [];
      return { projectId, sessionId, root, canRead, images };
    },
    visiblePromptReferenceThumbnails() {
      return this.promptReferencePreviewSelection.images.map(image => this.promptReferenceThumbnails[image.path])
        .filter(image => image?.preview);
    },
promptMentionCandidates() {
      const query = this.promptMentionQuery.trim().toLowerCase();
      return this.getSortedFiles()
        .filter(item => !query || item.path.toLowerCase().includes(query))
        .sort((left, right) => {
          if (!query) return this.compareProjectItems(left, right);
          const leftName = this.getPathName(left.path).toLowerCase();
          const rightName = this.getPathName(right.path).toLowerCase();
          const leftRank = leftName.startsWith(query) ? 0 : left.path.toLowerCase().startsWith(query) ? 1 : 2;
          const rightRank = rightName.startsWith(query) ? 0 : right.path.toLowerCase().startsWith(query) ? 1 : 2;
          return leftRank - rightRank || this.compareProjectItems(left, right);
        })
        .slice(0, 12);
    }
  },
  beforeUnmount() {
    this.stopStarterPromptRotation();
    this.clearChatImageSources();
    this.promptReferenceThumbnails = Object.create(null);
  },
  watch: {
    activeProjectId(value) {
      if (!value) this.clearChatImageSources();
    },
    showStarterPrompt: {
      handler: 'updateStarterPromptRotation',
      immediate: true
    },
prompt: 'handleActiveChatStateChanged',
    promptReferencePreviewSelection: {
      handler: 'updatePromptReferenceThumbnails',
      immediate: true
    },
attachedImages: {
      handler: 'handleActiveChatStateChanged',
      deep: true
    }
  },
  methods: {
    generatedImageModelLabel(model) {
      if (model.startsWith('gpt-image-')) return 'GPT Image';
      if (model.startsWith('gemini-')) return 'Nano Banana';
      return model;
    },
    sentChatImageSource(image) {
      return /^data:image\/(?:png|jpeg);base64,/i.test(image.src || '')
        ? image.src : this.chatImageSources[image.id];
    },
    async getChatImageReference(session, projectId, prompt, currentMessageId) {
      const namesImage = /이미지|사진|그림|스크린\s*샷|캡처|\b(?:image|photo|picture|screenshot)\b/i.test(prompt);
      const refersBack = /아까|위의|위에|이전|방금|저번|앞서|첨부한|올린|보낸|생성한|(?:^|\s)[이그저]\s|\b(?:this|that|previous|earlier|above|last|attached)\b/i.test(prompt);
      const markedArea = /표시한|표시된|동그라미|\b(?:marked|circled)\b/i.test(prompt);
      const asksForVisualEdit = /바꿔|수정|편집|지워|넣어|추가해|빼줘|크게|작게|다시\s*(?:만들|그려)|\b(?:edit|change|remove|add|resize|replace|regenerate)\b/i.test(prompt);
      const prior = (session.messages || []).filter(message => message.id !== currentMessageId).slice(-12);
      const previous = prior.at(-1);
      const followsGeneratedImage = previous?.role === 'assistant' && previous.imagePreviews?.length && asksForVisualEdit;
      if (!markedArea && !(namesImage && (refersBack || asksForVisualEdit)) && !followsGeneratedImage) return null;
      const refersToAttachment = /원본|첨부|올린|보낸|\b(?:original|attached|uploaded)\b/i.test(prompt);
      const refersToGenerated = /생성한|만들어\s*준|만든\s*(?:이미지|사진|그림)|\b(?:generated|resulting)\b/i.test(prompt);
      const role = refersToAttachment || (markedArea && !refersToGenerated) ? 'user'
        : refersToGenerated ? 'assistant' : '';
      const reference = prior.slice().reverse()
        .find(message => (!role || message.role === role) && message.imagePreviews?.length)?.imagePreviews.at(-1);
      if (!reference) return null;
      let source = reference.src;
      if (!source && projectId) {
        try {
          const [[, blob] = []] = await this.readChatImages(projectId, [reference.id]);
          if (blob && blob.size <= 12 * 1024 * 1024) {
            source = await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result);
              reader.onerror = () => reject(reader.error);
              reader.readAsDataURL(blob);
            });
          }
        } catch {
          return null;
        }
      }
      const data = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+=*)$/i.exec(source || '');
      if (!data || data[2].length > 16 * 1024 * 1024) return null;
      return { name: reference.name, mime_type: data[1].toLowerCase(), data: data[2] };
    },
    openChatImagePreview(source, name, attachmentId = '', referencePath = '') {
      const dialog = this.$refs?.chatImageDialog;
      if (!source || !dialog || dialog.open) return;
      this.chatImagePreview = {
        source, name: name || '첨부 이미지', attachmentId, referencePath,
        projectId: this.activeProjectId, sessionId: this.activeChatSessionId
      };
      dialog.showModal();
    },
    closeChatImagePreview() {
      this.$refs?.chatImageDialog?.close();
      this.onChatImagePreviewClosed();
    },
    onChatImagePreviewClosed() {
      this.chatImagePreview = null;
      this.resetChatImageMarkup?.();
      this.resetChatImageView?.();
    },
    clearChatImageSources() {
      this.chatImageLoadVersion++;
      this.closeChatImagePreview();
      for (const source of Object.values(this.chatImageSources)) URL.revokeObjectURL(source);
      this.chatImageSources = Object.create(null);
    },
    async loadChatImageSources() {
      this.clearChatImageSources();
      const version = this.chatImageLoadVersion;
      const projectId = this.activeProjectId;
      if (!projectId) return;
      const ids = [...new Set(this.chatMessages.flatMap(message => (message.imagePreviews || [])
        .filter(image => typeof image?.id === 'string' && image.id && !image.src).map(image => image.id)))];
      if (!ids.length) return;
      try {
        const records = await this.readChatImages(projectId, ids);
        if (version !== this.chatImageLoadVersion || projectId !== this.activeProjectId) return;
        for (const [id, blob] of records) this.chatImageSources[id] = URL.createObjectURL(blob);
      } catch (error) {
        console.warn('첨부 이미지 복원 실패:', error);
      }
    },
    updateStarterPromptRotation() {
      this.stopStarterPromptRotation();
      if (!this.showStarterPrompt) {
        this.starterPromptHovered = false;
        this.starterPromptFocused = false;
        return;
      }
      if (this.starterPromptHovered || this.starterPromptFocused) return;
      this.starterPromptRotationTimer = setInterval(() => {
        this.starterPromptIndex = (this.starterPromptIndex + 1) % this.starterPrompts.length;
      }, 5000);
    },
    stopStarterPromptRotation() {
      if (this.starterPromptRotationTimer === null) return;
      clearInterval(this.starterPromptRotationTimer);
      this.starterPromptRotationTimer = null;
    },
    setStarterPromptInteraction(kind, active) {
      if (kind === 'hover') this.starterPromptHovered = active;
      else this.starterPromptFocused = active;
      this.updateStarterPromptRotation();
    },
    sendStarterPrompt(sampleId = this.starterPrompt.id) {
      if (!this.showStarterPrompt) return;
      const sample = this.starterPrompts.find(item => item.id === sampleId);
      if (!sample) return;
      this.stopStarterPromptRotation();
      this.ensureChatSessionAvailable();
      this.prompt = sample.prompt;
      this.closePromptMentionMenu();
      return this.submitPrompt();
    },
adjustPromptBoxHeight(event) {
      const box = event && event.target ? event.target : this.$refs.promptBox;
      if (!box) return;
      const maxHeight = 188;
      box.style.height = 'auto';
      const nextHeight = Math.min(box.scrollHeight, maxHeight);
      box.style.height = `${nextHeight}px`;
      box.style.overflowY = box.scrollHeight > maxHeight ? 'auto' : 'hidden';
    },
handlePromptInput(event) {
      this.promptHistory = null;
      if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') {
        this.attachmentRedoHistory = [];
      }
      this.adjustPromptBoxHeight(event);
      const box = event.target;
      const cursor = box.selectionStart;
      const prefix = this.prompt.slice(0, cursor);
      const match = prefix.match(/(^|\s)@([^\s@]*)$/);
      if (!match) {
        this.closePromptMentionMenu();
        return;
      }
      this.promptMentionQuery = match[2];
      this.promptMentionStart = cursor - match[2].length - 1;
      this.promptMentionCursor = cursor;
      this.promptMentionActiveIndex = 0;
      this.promptMentionOpen = true;
      if (this.localInventoryComplete === false) {
        const projectId = this.activeProjectId;
        this.ensureLocalProjectInventory().catch(error => {
          if (projectId === this.activeProjectId && error.name !== 'AbortError') {
            this.showBackendToast(error.message || '전체 참조 파일을 확인하지 못했습니다.', 5000);
          }
        });
      }
      this.$nextTick(() => this.scrollPromptMentionActiveItem());
    },
handlePromptKeydown(event) {
      if (event.isComposing || event.keyCode === 229) return;
      const isOperationModeShortcut = event.ctrlKey
        && !event.metaKey
        && !event.altKey
        && !event.shiftKey
        && (event.code === 'Period' || event.key === '.');
      if (isOperationModeShortcut) {
        event.preventDefault();
        event.stopPropagation();
        this.cycleOperationMode();
        return;
      }
      if (this.undoPromptAttachment(event)) return;
      if (this.promptMentionOpen) {
        const candidates = this.promptMentionCandidates;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          if (!candidates.length) return;
          const direction = event.key === 'ArrowDown' ? 1 : -1;
          this.promptMentionActiveIndex = (this.promptMentionActiveIndex + direction + candidates.length) % candidates.length;
          this.$nextTick(() => this.scrollPromptMentionActiveItem());
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          this.closePromptMentionMenu();
          return;
        }
        if ((event.key === 'Enter' || event.key === 'Tab') && candidates.length) {
          event.preventDefault();
          this.selectPromptMention(candidates[this.promptMentionActiveIndex] || candidates[0]);
          return;
        }
      }
      if (event.key === 'Escape' && this.getEditingQueuedRequest()) {
        event.preventDefault();
        event.stopPropagation();
        this.cancelQueuedRequestEdit();
        return;
      }
      if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && this.navigatePromptHistory(event)) return;
      if (event.key === 'Enter') this.handlePromptEnter(event);
    },
navigatePromptHistory(event) {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
      const box = event.target;
      if (box.selectionStart !== 0 || box.selectionEnd !== 0) return false;
      const session = this.getActiveChatSession();
      if (!session || this.getEditingQueuedRequest(session)) return false;

      let history = this.promptHistory;
      if (!history || history.sessionId !== session.id || this.prompt !== history.entries[history.index]) {
        if (event.key !== 'ArrowUp' || this.prompt) return false;
        const entries = this.chatMessages
          .filter(message => message.role === 'user' && typeof message.content === 'string' && message.content.trim())
          .map(message => message.content)
          .reverse();
        if (!entries.length) return false;
        history = { sessionId: session.id, entries, index: -1 };
      }

      event.preventDefault();
      const index = history.index + (event.key === 'ArrowUp' ? 1 : -1);
      if (index >= history.entries.length) return true;
      this.promptHistory = index < 0 ? null : { ...history, index };
      this.prompt = history.entries[index] || '';
      this.$nextTick(() => {
        box.setSelectionRange(0, 0);
        this.adjustPromptBoxHeight({ target: box });
      });
      return true;
    },
undoPromptAttachment(event) {
      if (event.defaultPrevented || this.chatImagePreview) return false;
      const composer = this.$refs.promptBox?.closest('.chat-composer');
      const isPromptTarget = event.target === document.body
        || event.target === document.documentElement
        || composer?.contains(event.target);
      if (!isPromptTarget) return false;
      const key = (event.key || '').toLowerCase();
      const hasShortcutModifier = (event.ctrlKey || event.metaKey) && !event.altKey;
      const isRedoShortcut = hasShortcutModifier
        && ((event.shiftKey && key === 'z') || (!event.shiftKey && key === 'y'));
      const isUndoShortcut = hasShortcutModifier && !event.shiftKey && key === 'z';
      if (!isUndoShortcut && !isRedoShortcut) return false;

      const history = isRedoShortcut ? this.attachmentRedoHistory : this.attachmentUndoHistory;
      const snapshot = history[history.length - 1];
      const expectedPrompt = isRedoShortcut ? snapshot?.prompt : snapshot?.afterPrompt;
      if (!snapshot || this.prompt !== expectedPrompt) return false;

      const currentIds = this.attachedImages.map(image => image.id);
      const expectedIds = isRedoShortcut
        ? snapshot.attachments.map(image => image.id)
        : snapshot.afterIds;
      if (currentIds.length !== expectedIds.length
        || currentIds.some((id, index) => id !== expectedIds[index])) return false;

      event.preventDefault();
      history.pop();
      const nextHistory = isRedoShortcut ? this.attachmentUndoHistory : this.attachmentRedoHistory;
      nextHistory.push(snapshot);
      nextHistory.splice(0, Math.max(0, nextHistory.length - 20));
      this.prompt = isRedoShortcut ? snapshot.afterPrompt : snapshot.prompt;
      this.attachedImages = [...(isRedoShortcut ? snapshot.afterAttachments : snapshot.attachments)];
      this.closePromptMentionMenu();
      this.$nextTick(() => {
        const promptBox = this.$refs.promptBox;
        if (!promptBox) return;
        const selectionStart = Math.min(
          isRedoShortcut ? snapshot.afterSelectionStart : snapshot.selectionStart,
          this.prompt.length
        );
        const selectionEnd = Math.min(
          isRedoShortcut ? snapshot.afterSelectionEnd : snapshot.selectionEnd,
          this.prompt.length
        );
        promptBox.focus();
        promptBox.setSelectionRange(selectionStart, selectionEnd);
        this.adjustPromptBoxHeight();
      });
      return true;
    },
recordPromptAttachmentUndo(
      prompt,
      attachments,
      selectionStart,
      selectionEnd = selectionStart,
      afterSelectionStart = this.prompt.length,
      afterSelectionEnd = afterSelectionStart
    ) {
      this.attachmentUndoHistory.push({
        prompt,
        afterPrompt: this.prompt,
        attachments,
        afterAttachments: [...this.attachedImages],
        afterIds: this.attachedImages.map(image => image.id),
        selectionStart,
        selectionEnd,
        afterSelectionStart,
        afterSelectionEnd
      });
      this.attachmentUndoHistory.splice(0, Math.max(0, this.attachmentUndoHistory.length - 20));
      this.attachmentRedoHistory = [];
    },
scrollPromptMentionActiveItem() {
      const menu = this.$refs.promptMentionMenu;
      const activeItem = menu?.querySelector('.prompt-mention-item.active');
      if (!menu || !activeItem) return;
      const itemTop = activeItem.offsetTop;
      const itemBottom = itemTop + activeItem.offsetHeight;
      if (itemTop < menu.scrollTop) {
        menu.scrollTop = itemTop;
      } else if (itemBottom > menu.scrollTop + menu.clientHeight) {
        menu.scrollTop = itemBottom - menu.clientHeight;
      }
    },
selectPromptMention(item) {
      if (!item || this.promptMentionStart < 0 || this.promptMentionCursor < 0) return;
      const itemPath = this.normalizeProjectPath(item.path);
      const mention = `@${itemPath}${item.isFolder ? '/' : ''} `;
      const previousPrompt = `${this.prompt.slice(0, this.promptMentionStart)}${this.prompt.slice(this.promptMentionCursor)}`;
      const previousCursor = this.promptMentionStart;
      const nextCursor = this.promptMentionStart + mention.length;
      this.prompt = `${this.prompt.slice(0, this.promptMentionStart)}${mention}${this.prompt.slice(this.promptMentionCursor)}`;
      this.recordPromptAttachmentUndo(previousPrompt, [...this.attachedImages], previousCursor, previousCursor, nextCursor);
      this.closePromptMentionMenu();
      this.$nextTick(() => {
        const box = this.$refs.promptBox;
        if (!box) return;
        box.focus();
        box.setSelectionRange(nextCursor, nextCursor);
        this.adjustPromptBoxHeight();
      });
    },
closePromptMentionMenu() {
      this.promptMentionOpen = false;
      this.promptMentionQuery = '';
      this.promptMentionStart = -1;
      this.promptMentionCursor = -1;
      this.promptMentionActiveIndex = 0;
    },
handlePromptEnter(event) {
      if (event.shiftKey || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      this.submitPrompt();
    },
async handleImagePaste(event) {
      const files = Array.from(event.clipboardData?.files || [])
        .filter(file => this.isAttachableFile(file));
      if (!files.length) return;
      event.preventDefault();
      await this.addImageFiles(files);
    },
handleImageDragEnter(event) {
      const hasProjectReference = this.eventHasProjectReference(event);
      const hasExternalFiles = this.eventHasImageFiles(event);
      if (!hasProjectReference && !hasExternalFiles) return;
      if (event.currentTarget && event.relatedTarget && event.currentTarget.contains(event.relatedTarget)) return;
      this.imageDragDepth += 1;
      this.isProjectReferenceDragging = hasProjectReference;
      this.isImageDragging = !hasProjectReference && hasExternalFiles;
    },
handleImageDragOver(event) {
      if (this.eventHasProjectReference(event)) {
        this.isProjectReferenceDragging = true;
        this.isImageDragging = false;
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
        return;
      }
      if (!this.eventHasImageFiles(event)) return;
      this.isImageDragging = true;
      this.isProjectReferenceDragging = false;
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy';
      }
    },
handleImageDragLeave(event) {
      if (event.currentTarget && event.relatedTarget && event.currentTarget.contains(event.relatedTarget)) return;
      this.imageDragDepth = Math.max(0, this.imageDragDepth - 1);
      if (this.imageDragDepth === 0) {
        this.isImageDragging = false;
        this.isProjectReferenceDragging = false;
      }
    },
async handleImageDrop(event) {
      this.imageDragDepth = 0;
      this.isImageDragging = false;
      this.isProjectReferenceDragging = false;
      if (this.eventHasProjectReference(event)) {
        this.addProjectReferenceToPrompt(
          event.dataTransfer?.getData(BACKEND_PROJECT_REFERENCE_MIME) || this.dragPath
        );
        return;
      }
      const previewImage = this.takeEditorPaneImageDrag?.(event);
      const files = Array.from(previewImage ? [previewImage] : event.dataTransfer?.files || [])
        .filter(file => this.isAttachableFile(file));
      await this.addImageFiles(files);
    },
eventHasProjectReference(event) {
      const types = Array.from(event.dataTransfer?.types || []);
      return types.includes(BACKEND_PROJECT_REFERENCE_MIME)
        || (!!this.dragPath && !types.includes('Files') && !this.hasEditorPaneImageDrag?.(event));
    },
addProjectReferenceToPrompt(path) {
      const cleanPath = this.normalizeProjectPath(path);
      const item = this.files.find(file => this.normalizeProjectPath(file.path) === cleanPath);
      if (!item) return;

      const reference = `@${cleanPath}${item.isFolder ? '/' : ''}`;
      const escapedReference = reference.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(^|\\s)${escapedReference}(?=\\s|$)`).test(this.prompt)) {
        this.showBackendToast('이미 첨부된 파일 또는 폴더입니다.');
        return;
      }

      const previousPrompt = this.prompt;
      const previousCursor = this.prompt.length;
      const leadingSpace = this.prompt && !/\s$/.test(this.prompt) ? ' ' : '';
      this.prompt = `${this.prompt}${leadingSpace}${reference} `;
      const nextCursor = this.prompt.length;
      this.recordPromptAttachmentUndo(previousPrompt, [...this.attachedImages], previousCursor, previousCursor, nextCursor);
      this.closePromptMentionMenu();
      this.$nextTick(() => {
        const promptBox = this.$refs.promptBox;
        if (!promptBox) return;
        promptBox.focus();
        promptBox.setSelectionRange(nextCursor, nextCursor);
        this.adjustPromptBoxHeight();
      });
    },
eventHasImageFiles(event) {
      if (this.hasEditorPaneImageDrag?.(event)) return true;
      const types = Array.from(event.dataTransfer?.types || []);
      if (types.includes('Files')) {
        return true;
      }
      const items = Array.from(event.dataTransfer?.items || []);
      return items.some(item => item.kind === 'file');
    },
isImageFile(file) {
      if (!file) return false;
      if (file.type && file.type.startsWith('image/')) return true;
      return /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name || '');
    },
isTextFile(file) {
      if (!file || !file.name) return false;
      const name = file.name.toLowerCase();
      if (['dockerfile', 'makefile', '.env.example'].includes(name)) return true;
      return /\.(py|java|php|js|ts|tsx|jsx|html?|css|sql|json|ya?ml|xml|csv|md|txt|log|ini|toml|properties|gradle|sh|ps1)$/i.test(name);
    },
isAttachableFile(file) {
      return this.isImageFile(file) || this.isTextFile(file);
    },
async addImageFiles(files) {
      const attachableFiles = files.filter(file => this.isAttachableFile(file));
      if (!attachableFiles.length) return;

      const availableSlots = this.maxAttachedImages - this.attachedImages.length - this.promptReferenceImages.length;
      if (availableSlots <= 0) {
        window.alert(`파일은 최대 ${this.maxAttachedImages}개까지 첨부할 수 있습니다.`);
        return;
      }

      const limitedFiles = attachableFiles.slice(0, availableSlots);
      if (limitedFiles.length < attachableFiles.length) {
        window.alert(`파일은 최대 ${this.maxAttachedImages}개까지 첨부할 수 있습니다.`);
      }

      const previousAttachments = [...this.attachedImages];
      for (const file of limitedFiles) {
        try {
          const attachment = this.isImageFile(file)
            ? await this.prepareImageForPrompt(file)
            : await this.prepareTextFileForPrompt(file);
          this.attachedImages.push(attachment);
        } catch (error) {
          console.error('File attach failed:', error);
          window.alert(error.message || '파일을 첨부하지 못했습니다.');
        }
      }
      if (this.attachedImages.length > previousAttachments.length) {
        const promptBox = this.$refs.promptBox;
        const selectionStart = promptBox?.selectionStart ?? this.prompt.length;
        const selectionEnd = promptBox?.selectionEnd ?? selectionStart;
        this.recordPromptAttachmentUndo(
          this.prompt,
          previousAttachments,
          selectionStart,
          selectionEnd,
          selectionStart,
          selectionEnd
        );
      }
    },
prepareImageForPrompt(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Failed to read image file.'));
        reader.onload = () => {
          const sourceUrl = reader.result;
          const image = new Image();
          image.onerror = () => reject(new Error('Failed to load image.'));
          image.onload = () => {
            const { width, height } = this.getResizedImageSize(image.width, image.height);
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(image, 0, 0, width, height);

            const outputType = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
            const dataUrl = canvas.toDataURL(outputType, outputType === 'image/jpeg' ? this.imageQuality : undefined);
            resolve(this.createChatImageAttachment(dataUrl, outputType, file.name));
          };
          image.src = sourceUrl;
        };
        reader.readAsDataURL(file);
      });
    },
createChatImageAttachment(preview, mimeType, name) {
      return {
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        name: name || 'image',
        mime_type: mimeType,
        data: preview.slice(preview.indexOf(',') + 1),
        preview
      };
    },
async prepareTextFileForPrompt(file) {
      if (file.size > this.maxTextFileSize) {
        throw new Error('텍스트 파일은 5MB 이하만 첨부할 수 있습니다.');
      }
      const content = await file.text();
      if (content.includes('\0')) {
        throw new Error('바이너리 파일은 첨부할 수 없습니다.');
      }
      return {
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        name: file.name,
        extension: (file.name.split('.').pop() || file.name).toLowerCase(),
        mime_type: file.type || 'text/plain',
        original_size: file.size,
        content
      };
    },
getResizedImageSize(width, height) {
      const longSide = Math.max(width, height);
      if (longSide <= this.maxImageLongSide) {
        return { width, height };
      }
      const ratio = this.maxImageLongSide / longSide;
      return {
        width: Math.round(width * ratio),
        height: Math.round(height * ratio)
      };
    },
removeAttachedImage(index) {
      this.attachedImages.splice(index, 1);
      this.attachmentUndoHistory = [];
      this.attachmentRedoHistory = [];
    },
getPromptWithoutImageReference(path) {
      const prompt = this.prompt;
      let nextPrompt = '';
      let end = 0;
      let firstRemoval = -1;
      for (const match of prompt.matchAll(promptReferencePattern)) {
        if (this.normalizeProjectPath(match[2].replace(/\/$/, '')) !== path) continue;
        const start = match.index + match[1].length;
        if (firstRemoval === -1) firstRemoval = start;
        nextPrompt += prompt.slice(end, start);
        end = match.index + match[0].length;
        if (prompt[end] === ' ') end++;
      }
      return firstRemoval === -1 ? null : { prompt: nextPrompt + prompt.slice(end), cursor: firstRemoval };
    },
removePromptReferenceImage(path) {
      const replacement = this.getPromptWithoutImageReference(path);
      if (!replacement) return;
      const previousPrompt = this.prompt;
      const promptBox = this.$refs.promptBox;
      const previousStart = promptBox?.selectionStart ?? previousPrompt.length;
      const previousEnd = promptBox?.selectionEnd ?? previousStart;
      this.prompt = replacement.prompt;
      this.recordPromptAttachmentUndo(previousPrompt, [...this.attachedImages], previousStart, previousEnd, replacement.cursor);
      this.closePromptMentionMenu();
      this.$nextTick(() => {
        promptBox?.focus();
        promptBox?.setSelectionRange(replacement.cursor, replacement.cursor);
        this.adjustPromptBoxHeight();
      });
    },
getRequestImages(attachedImages = this.attachedImages) {
      return attachedImages.filter(image => image.data).map(image => ({
        name: image.name,
        mime_type: image.mime_type,
        data: image.data
      }));
    },
getChatAttachmentPreviews(attachments) {
      return attachments
        .filter(image => image.data && /^data:image\/(?:png|jpeg);base64,/i.test(image.preview || ''))
        .map(image => ({ id: image.id, name: image.name || '첨부 이미지', src: image.preview }));
    },
getImageReferences(references) {
      return references
        .filter(path => !path.endsWith('/'))
        .map(path => ({ path, type: getProjectPreviewImageType(path) }))
        .filter(image => image.type);
    },
async preparePromptReferenceImage({ path, type }, assertCurrent) {
      if (this.isIgnoredProjectPath(path) || window.BackendCodingProtectedPaths?.blocks(path)) {
        throw new Error('프로젝트에서 접근이 제한된 파일입니다.');
      }
      const file = type === 'image/svg+xml' ? this.files.find(item => item.path === path) : null;
      const source = file?.contentDirty && file.contentLoaded !== false
        ? new Blob([this.getFileContent(file)], { type })
        : await this.getLocalProjectFile(path);
      assertCurrent();
      if (!source?.size) throw new Error('이미지 파일이 비어 있거나 존재하지 않습니다.');
      if (source.size > BACKEND_LOCAL_FILE_CACHE_MAX_SIZE) throw new Error('이미지 파일이 32MB를 초과합니다.');
      const bytes = source instanceof Blob ? source : await source.arrayBuffer();
      assertCurrent();
      return this.prepareImageForPrompt(new File([bytes], path, { type }));
    },
updatePromptReferenceThumbnails(selection, previous) {
      const { projectId, sessionId, root, canRead, images } = selection;
      if (!canRead || !previous || previous.projectId !== projectId || previous.sessionId !== sessionId || previous.root !== root) {
        this.promptReferenceThumbnails = Object.create(null);
      }
      const wanted = new Map(images.map(image => [image.path, image.version]));
      for (const [path, thumbnail] of Object.entries(this.promptReferenceThumbnails)) {
        if (!wanted.has(path) || wanted.get(path) !== thumbnail.version) delete this.promptReferenceThumbnails[path];
      }
      for (const image of images) {
        if (this.promptReferenceThumbnails[image.path]) continue;
        this.promptReferenceThumbnails[image.path] = { path: image.path, version: image.version, preview: '' };
        const thumbnail = this.promptReferenceThumbnails[image.path];
        const isCurrent = () => this.promptReferenceThumbnails[image.path] === thumbnail
          && this.activeProjectId === projectId && this.activeChatSessionId === sessionId
          && this.directoryHandle === root && !this.localConnectionLost && this.localPermissionStatus === 'granted';
        const assertCurrent = () => {
          if (!isCurrent()) throw new DOMException('이미지 참조가 변경되었습니다.', 'AbortError');
        };
        void this.preparePromptReferenceImage(image, assertCurrent).then(attachment => {
          if (isCurrent()) thumbnail.preview = attachment.preview;
        }).catch(() => {
          // Sending the prompt reports errors with the path if the image still cannot be read.
        });
      }
    },
async preparePromptReferenceAttachments(references, attachmentCount, signal) {
      const imageReferences = this.getImageReferences(references);
      if (!imageReferences.length) return [];
      if (attachmentCount + imageReferences.length > this.maxAttachedImages) {
        throw new Error(`참조 이미지와 직접 첨부한 파일은 합계 ${this.maxAttachedImages}개까지 전송할 수 있습니다.`);
      }
      const assertProject = this.createLocalProjectGuard();
      const assertCurrent = () => {
        signal.throwIfAborted();
        assertProject();
      };
      const attachments = [];
      for (const { path, type } of imageReferences) {
        assertCurrent();
        try {
          attachments.push(await this.preparePromptReferenceImage({ path, type }, assertCurrent));
          assertCurrent();
        } catch (error) {
          assertCurrent();
          throw new Error(`참조 이미지 @${path}을(를) 첨부하지 못했습니다. ${error.message}`, { cause: error });
        }
      }
      return attachments;
    },
getRequestAttachments(prompt, attachedImages = this.attachedImages) {
      const textFiles = attachedImages.filter(file => typeof file.content === 'string');
      const encoder = new TextEncoder();
      let remainingBytes = BACKEND_ATTACHMENT_TOTAL_PROMPT_BYTES;
      return textFiles.map((file, index) => {
        const remainingFiles = textFiles.length - index;
        const maxBytes = Math.max(1, Math.floor(remainingBytes / remainingFiles));
        const selectedContent = selectBackendTextAttachmentContent(file.content, prompt, file.name, maxBytes);
        const content = limitBackendUtf8Text(selectedContent, maxBytes);
        remainingBytes -= encoder.encode(content).length;
        return {
          name: file.name,
          mime_type: file.mime_type,
          original_size: file.original_size || file.content.length,
          truncated: content.length < file.content.length,
          content
        };
      });
    },
getPromptReferences(prompt, fileIndex) {
      const references = [];
      const seen = new Set();
      for (const match of (prompt || '').matchAll(promptReferencePattern)) {
        const rawPath = match[2];
        const cleanPath = this.normalizeProjectPath(rawPath.replace(/\/$/, ''));
        const item = fileIndex ? fileIndex.get(cleanPath)
          : this.files.find(file => this.normalizeProjectPath(file.path) === cleanPath);
        if (!item) continue;
        const reference = item.isFolder ? `${cleanPath}/` : cleanPath;
        if (seen.has(reference)) continue;
        seen.add(reference);
        references.push(reference);
      }
      return references;
    }
  }
};
