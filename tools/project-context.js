// [AI_CODING_01][MINSEUNGJUN] context/project-context: existing state and behavior.
window.BackendCodingModules['context-project-context'] = {
  data() {
    return {
projectContextIndexes: {},
projectContextIndexSyncPromises: {},
projectContextMenuOpen: false,
projectContextMenuId: '',
projectContextMenuX: 0,
projectContextMenuY: 0
    };
  },
  computed: {

  },
  watch: {

  },
  methods: {
getCodeFiles() {
      return this.files
        .filter(file => !file.isFolder && !file.isBinary && !this.isIgnoredProjectPath(file.path))
        .filter(file => !(this.language === 'php' && /(?:^|\/)\.env(?:\.|$)/i.test(file.path)
          && !/(?:^|\/)\.env\.example$/i.test(file.path)))
        .map(file => ({
          path: file.path,
          content: this.getFileContent(file),
          contentLoaded: file.contentLoaded !== false,
          contentDirty: !!file.contentDirty,
          sourceSignature: file.sourceSignature || '',
          size: Number(file.size) || 0,
          lastModified: Number(file.lastModified) || 0
        }));
    },
getLoadedCodeFileContents(projectFiles = this.getCodeFiles()) {
      return Object.fromEntries((projectFiles || [])
        .filter(file => file.contentLoaded !== false)
        .map(file => [this.normalizeProjectPath(file.path), this.getFileContent(file)]));
    },
getProjectContextIndex(projectFiles = this.getCodeFiles()) {
      return (projectFiles || []).map(file => {
        const content = String(this.getFileContent(file));
        const symbols = Array.isArray(file.indexSymbols) ? [...file.indexSymbols] : [];
        const imports = Array.isArray(file.indexImports) ? [...file.indexImports] : [];
        const addUnique = (target, value) => {
          const normalized = String(value || '').trim();
          if (normalized && !target.includes(normalized) && target.length < 64) target.push(normalized);
        };
        const symbolPattern = /(?:^|\n)\s*(?:(?:export|public|private|protected|static|final|abstract|async)\s+)*(?:def|class|interface|enum|record|function)\s+([A-Za-z_$][\w$]*)/g;
        let match;
        if (file.contentLoaded !== false) {
          while ((match = symbolPattern.exec(content)) !== null) addUnique(symbols, match[1]);
        }
        const importPatterns = [
          /(?:^|\n)\s*(?:from|import)\s+([A-Za-z_$][\w$.]*)/g,
          /\bfrom\s+['"]([^'"]+)['"]/g,
          /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g
        ];
        if (file.contentLoaded !== false) {
          importPatterns.forEach(pattern => {
            while ((match = pattern.exec(content)) !== null) addUnique(imports, match[1]);
          });
        }
        const contentSignature = this.getAiChangeContentSignature(content);
        return {
          path: this.normalizeProjectPath(file.path),
          size: file.contentLoaded === false ? Number(file.size) || 0 : new Blob([content]).size,
          content_signature: file.contentDirty || !file.sourceSignature
            ? contentSignature
            : file.sourceSignature,
          symbols,
          imports
        };
      });
    },
getProjectContextRevision(index) {
      const signatureSource = [...(index || [])]
        .sort((left, right) => left.path.localeCompare(right.path))
        .map(file => `${file.path}\0${file.size}\0${file.content_signature}\0${file.symbols.join(',')}\0${file.imports.join(',')}`)
        .join('\n');
      return this.getAiChangeContentSignature(signatureSource);
    },
getProjectContextIndexEntrySignature(file) {
      return [
        file.size,
        file.content_signature,
        ...(file.symbols || []),
        '\0',
        ...(file.imports || [])
      ].join('\0');
    },
getProjectContextIndexChanges(index, previousSignatures = {}) {
      const nextSignatures = Object.fromEntries((index || []).map(file => [
        file.path,
        this.getProjectContextIndexEntrySignature(file)
      ]));
      const files = (index || []).filter(file => previousSignatures[file.path] !== nextSignatures[file.path]);
      const deletedPaths = Object.keys(previousSignatures).filter(path => !Object.prototype.hasOwnProperty.call(nextSignatures, path));
      return { files, deletedPaths, nextSignatures };
    },
async performProjectContextIndexSync(index, projectRevision, signal, forceReset = false, projectId = this.activeProjectId || 'active-project') {
      if (this.localInventoryComplete === false) throw new Error('전체 파일 탐색 전에는 프로젝트 인덱스를 교체할 수 없습니다.');
      const previous = forceReset ? null : this.projectContextIndexes[projectId];
      if (previous?.indexId && previous.revision === projectRevision) return previous.indexId;
      const changes = this.getProjectContextIndexChanges(index, previous?.signatures || {});
      const operations = forceReset || !previous?.indexId
        ? index.map(file => ({ type: 'file', value: file }))
        : [
            ...changes.files.map(file => ({ type: 'file', value: file })),
            ...changes.deletedPaths.map(path => ({ type: 'delete', value: path }))
          ];
      const pageCount = Math.max(1, Math.ceil(operations.length / BACKEND_CONTEXT_INDEX_PAGE_SIZE));
      let indexId = forceReset ? '' : (previous?.indexId || '');
      for (let page = 0; page < pageCount; page += 1) {
        const pageOperations = operations.slice(
          page * BACKEND_CONTEXT_INDEX_PAGE_SIZE,
          (page + 1) * BACKEND_CONTEXT_INDEX_PAGE_SIZE
        );
        const response = await this.api.syncBackendContextIndex({
          index_id: indexId || undefined,
          base_revision: forceReset || !previous?.indexId ? undefined : previous.revision,
          project_revision: projectRevision,
          reset: forceReset || !previous?.indexId,
          page,
          page_count: pageCount,
          complete: page === pageCount - 1,
          files: pageOperations.filter(item => item.type === 'file').map(item => item.value),
          deleted_paths: pageOperations.filter(item => item.type === 'delete').map(item => item.value)
        }, signal);
        if (!response?.index_id || response.project_revision !== projectRevision) {
          throw new Error('프로젝트 인덱스 동기화 응답이 올바르지 않습니다.');
        }
        indexId = response.index_id;
        if (response.complete !== (page === pageCount - 1)) {
          throw new Error('프로젝트 인덱스 페이지 상태가 올바르지 않습니다.');
        }
      }
      this.projectContextIndexes[projectId] = {
        indexId,
        revision: projectRevision,
        signatures: changes.nextSignatures
      };
      const mode = forceReset || !previous?.indexId ? '페이지' : '변경분';
      this.appendLog(`프로젝트 인덱스 ${mode} 동기화: ${operations.length.toLocaleString()}개 항목`);
      return indexId;
    },
async syncProjectContextIndex(index, projectRevision, signal, forceReset = false) {
      if (!this.api?.syncBackendContextIndex) return '';
      const projectId = this.activeProjectId || 'active-project';
      const previousSync = this.projectContextIndexSyncPromises[projectId] || Promise.resolve();
      const syncPromise = previousSync
        .catch(() => {})
        .then(async () => {
          try {
            return await this.performProjectContextIndexSync(index, projectRevision, signal, forceReset, projectId);
          } catch (error) {
            if (!forceReset && [409, 410].includes(error.status)) {
              delete this.projectContextIndexes[projectId];
              return this.performProjectContextIndexSync(index, projectRevision, signal, true, projectId);
            }
            throw error;
          }
        });
      this.projectContextIndexSyncPromises[projectId] = syncPromise;
      try {
        return await syncPromise;
      } finally {
        if (this.projectContextIndexSyncPromises[projectId] === syncPromise) {
          delete this.projectContextIndexSyncPromises[projectId];
        }
      }
    },
async prepareProjectContext(prompt, references, projectFiles, signal, allowRefresh = true, cacheTask = null) {
      if (this.localInventoryComplete === false) {
        await this.ensureLocalProjectInventory({ signal });
        projectFiles = this.getCodeFiles();
      }
      const history = cacheTask?.history || [];
      const conversationSummary = cacheTask?.conversationSummary || '';
      const prepareFallback = async () => {
        const selected = this.getRequestCodeFiles(prompt, references, projectFiles, history, conversationSummary);
        const selectedPaths = selected.map(file => file.path);
        if (cacheTask) cacheTask.cachePaths = selectedPaths;
        await this.loadProjectFilesForRequest(selectedPaths);
        const currentFiles = new Map(this.getCodeFiles().map(file => [this.normalizeProjectPath(file.path), file]));
        return selected.map(file => {
          const current = currentFiles.get(this.normalizeProjectPath(file.path)) || file;
          return { path: current.path, content: this.getFileContent(current) };
        });
      };
      if (!this.api?.planBackendContext) {
        return {
          files: await prepareFallback(),
          contextId: '',
          projectRevision: '',
          planned: false
        };
      }
      try {
        const index = this.getProjectContextIndex(projectFiles);
        const projectRevision = this.getProjectContextRevision(index);
        let indexId = await this.syncProjectContextIndex(index, projectRevision, signal);
        const planPayload = {
          prompt,
          history,
          conversation_summary: conversationSummary,
          project_revision: projectRevision,
          language: this.language,
          framework: this.framework,
          active_file: this.activeFile ? this.activePath : '',
          references,
          files: indexId ? [] : index,
          index_id: indexId || undefined,
          db_name: window.BackendCodingConfig ? window.BackendCodingConfig.dbName : undefined
        };
        let plan;
        try {
          plan = await this.api.planBackendContext(planPayload, signal);
        } catch (error) {
          if (!indexId || ![409, 410].includes(error.status)) throw error;
          delete this.projectContextIndexes[this.activeProjectId || 'active-project'];
          indexId = await this.syncProjectContextIndex(index, projectRevision, signal, true);
          planPayload.index_id = indexId;
          plan = await this.api.planBackendContext(planPayload, signal);
        }
        if (!plan?.context_id || plan.project_revision !== projectRevision || !Array.isArray(plan.requested_files)) {
          throw new Error('프로젝트 컨텍스트 계획 응답이 올바르지 않습니다.');
        }
        const signatureMap = new Map(index.map(file => [file.path, file.content_signature]));
        const sizeMap = new Map(index.map(file => [file.path, file.size]));
        let files = [];
        let expansionCount = 0;
        while (true) {
          const requestedPaths = [...new Set(plan.requested_files.map(path => this.normalizeProjectPath(path)))];
          if (requestedPaths.length !== plan.requested_files.length
            || requestedPaths.length > BACKEND_AI_REQUEST_MAX_FILE_COUNT
            || requestedPaths.some(path => !signatureMap.has(path))
            || requestedPaths.reduce((total, path) => total + (sizeMap.get(path) || 0), 0)
              > BACKEND_AI_REQUEST_MAX_TOTAL_SIZE) {
            throw new Error('서버가 존재하지 않거나 중복된 프로젝트 파일을 요청했습니다.');
          }
          if (cacheTask) cacheTask.cachePaths = requestedPaths;
          await this.loadProjectFilesForRequest(requestedPaths);
          const fileMap = new Map(this.getCodeFiles().map(file => [this.normalizeProjectPath(file.path), file]));
          const changedAfterPlan = requestedPaths.some(path => {
            const file = fileMap.get(path);
            const currentSourceSignature = file?.contentDirty || !file?.sourceSignature
              ? this.getAiChangeContentSignature(this.getFileContent(file))
              : file.sourceSignature;
            return currentSourceSignature !== signatureMap.get(path);
          });
          if (changedAfterPlan && allowRefresh) {
            return this.prepareProjectContext(prompt, references, this.getCodeFiles(), signal, false, cacheTask);
          }
          if (changedAfterPlan) throw new Error('컨텍스트 계획 중 로컬 파일이 변경되었습니다.');
          files = requestedPaths.map(path => {
            const file = fileMap.get(path);
            if (!file) throw new Error(`서버가 존재하지 않는 프로젝트 파일을 요청했습니다: ${path}`);
            return {
              path: file.path,
              content: this.getFileContent(file),
              source_signature: signatureMap.get(path),
              content_signature: this.getAiChangeContentSignature(this.getFileContent(file))
            };
          });
          if (plan.complete === true
            || !this.api.expandBackendContext
            || expansionCount >= BACKEND_CONTEXT_MAX_EXPANSION_ROUNDS) break;

          const expandedPlan = await this.api.expandBackendContext({
            context_id: plan.context_id,
            project_revision: projectRevision,
            files
          }, signal);
          if (!expandedPlan?.context_id
            || expandedPlan.context_id !== plan.context_id
            || expandedPlan.project_revision !== projectRevision
            || !Array.isArray(expandedPlan.requested_files)) {
            throw new Error('프로젝트 컨텍스트 확장 응답이 올바르지 않습니다.');
          }
          const expandedPaths = [...new Set(expandedPlan.requested_files.map(path => this.normalizeProjectPath(path)))];
          if (expandedPaths.length !== expandedPlan.requested_files.length
            || requestedPaths.some(path => !expandedPaths.includes(path))) {
            throw new Error('프로젝트 컨텍스트 확장 파일 목록이 올바르지 않습니다.');
          }
          const addedCount = expandedPaths.length - requestedPaths.length;
          expandedPlan.requested_files = expandedPaths;
          plan = expandedPlan;
          expansionCount += 1;
          if (addedCount <= 0) break;
          this.appendLog(`의존성 분석으로 프로젝트 파일 ${addedCount.toLocaleString()}개를 추가로 요청했습니다.`);
        }
        return { files, contextId: plan.context_id, projectRevision, planned: true };
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        console.warn('프로젝트 컨텍스트 계획 실패, 로컬 선별 사용:', error);
        this.appendLog('프로젝트 컨텍스트 계획 API를 사용할 수 없어 로컬 파일 선별 방식으로 계속합니다.');
        return {
          files: await prepareFallback(),
          contextId: '',
          projectRevision: '',
          planned: false
        };
      }
    },
applyPreparedProjectContext(payload, prepared) {
      payload.files = prepared.files;
      if (prepared.contextId) {
        payload.context_id = prepared.contextId;
        payload.project_revision = prepared.projectRevision;
      } else {
        delete payload.context_id;
        delete payload.project_revision;
      }
    },
getRequestCodeFiles(prompt, references = [], projectFiles = this.getCodeFiles(), history = [], conversationSummary = '') {
      const files = projectFiles || [];
      const getFileSize = file => file.contentLoaded === false
        ? Number(file.size) || 0
        : new Blob([this.getFileContent(file)]).size;
      const totalSize = files.reduce((total, file) => total + getFileSize(file), 0);
      if (files.length <= BACKEND_AI_REQUEST_MAX_FILE_COUNT && totalSize <= BACKEND_AI_REQUEST_MAX_TOTAL_SIZE) {
        return files;
      }

      const normalizedActivePath = this.normalizeProjectPath(this.activePath);
      const normalizedReferences = (references || []).map(reference => ({
        path: this.normalizeProjectPath(reference),
        isFolder: String(reference || '').replace(/\\/g, '/').endsWith('/')
      })).filter(reference => reference.path);
      const openPathIndexes = new Map(this.openFilePaths.map((path, index) => (
        [this.normalizeProjectPath(path), index]
      )));
      const ignoredTerms = new Set([
        '파일', '코드', '수정', '추가', '삭제', '변경', '해줘', '만들어',
        'the', 'file', 'code', 'this', 'that', 'with', 'from'
      ]);
      const terms = [...new Set(((prompt || '').match(/[A-Za-z0-9_$.-]{3,}|[가-힣]{2,}/g) || [])
        .map(term => term.toLowerCase())
        .filter(term => !ignoredTerms.has(term)))];
      const commonProjectFiles = /(?:^|\/)(?:requirements\.txt|pyproject\.toml|pom\.xml|build\.gradle|package\.json|composer\.json|composer\.lock|dockerfile)$/i;
      const historyPaths = new Set(history.flatMap(message => message.changed_paths || []));
      const historyTerms = [...new Set(([conversationSummary, ...history.map(message => message.content)].join('\n')
        .match(/[A-Za-z0-9_$.-]{3,}|[가-힣]{2,}/g) || []).map(term => term.toLowerCase()))]
        .filter(term => !ignoredTerms.has(term));

      const candidates = files.map((file, index) => {
        const path = this.normalizeProjectPath(file.path);
        const loweredPath = path.toLowerCase();
        const referenced = normalizedReferences.some(reference => (
          path === reference.path || (reference.isFolder && path.startsWith(`${reference.path}/`))
        ));
        let score = referenced ? 100000 : 0;
        if (path === normalizedActivePath) score += 50000;
        if (historyPaths.has(path)) score += 10000;
        score += Math.min(1000, historyTerms.filter(term => loweredPath.includes(term)).length * 50);
        if (openPathIndexes.has(path)) score += 10000 - Math.min(openPathIndexes.get(path), 9999);
        if (commonProjectFiles.test(loweredPath)) score += 500;
        const searchableContent = String(this.getFileContent(file)).slice(0, 64 * 1024).toLowerCase();
        terms.forEach(term => {
          if (loweredPath.includes(term)) score += 400;
          if (searchableContent.includes(term)) score += 20;
        });
        return { file, index, score };
      }).sort((left, right) => right.score - left.score || left.index - right.index);

      const selected = [];
      let selectedSize = 0;
      for (const candidate of candidates) {
        if (selected.length >= BACKEND_AI_REQUEST_MAX_FILE_COUNT) break;
        const fileSize = getFileSize(candidate.file);
        if (fileSize > BACKEND_PROJECT_MAX_TEXT_FILE_SIZE
          || selectedSize + fileSize > BACKEND_AI_REQUEST_MAX_TOTAL_SIZE) continue;
        selected.push(candidate.file);
        selectedSize += fileSize;
      }
      return selected;
    }
  }
};
