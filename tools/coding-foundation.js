// 백엔드 코딩 기본 AI 모델: 앤쓰로픽 클로드 하이쿠 4.5 우선, 없으면 get_ai_model.php 기본값 사용
const BACKEND_DEFAULT_MODEL_IDS = ['claude-haiku-4-5'];
const USER_MESSAGE_COLLAPSE_MAX_CHARS = 200;
const USER_MESSAGE_COLLAPSE_MAX_LINES = 5;
const BACKEND_CODING_DB_NAME = 'backend-coding';
const BACKEND_CODING_DB_VERSION = 7;
const BACKEND_PROJECT_MAX_FILE_COUNT = 10000;
const BACKEND_PROJECT_MAX_TOTAL_SIZE = 1024 * 1024 * 1024;
const BACKEND_LOCAL_PROJECT_MAX_FILE_COUNT = 25000;
const BACKEND_LOCAL_PROJECT_MAX_TOTAL_SIZE = 5 * 1024 * 1024 * 1024;
const BACKEND_PROJECT_MAX_TEXT_FILE_SIZE = 5 * 1024 * 1024;
const BACKEND_AI_REQUEST_MAX_FILE_COUNT = 48;
const BACKEND_AI_REQUEST_MAX_TOTAL_SIZE = 5 * 1024 * 1024;
const BACKEND_CONTEXT_MAX_EXPANSION_ROUNDS = 2;
const BACKEND_CONTEXT_INDEX_PAGE_SIZE = 500;
const BACKEND_CHAT_HISTORY_DEFAULT_TURNS = 5;
const BACKEND_CHAT_HISTORY_MIN_TURNS = 3;
const BACKEND_CHAT_HISTORY_MAX_TURNS = 20;
const BACKEND_EDITOR_PREFERENCES_STORAGE_KEY = 'backend-coding-editor-preferences';
const BACKEND_EDITOR_PREFERENCES_DEFAULTS = Object.freeze({
  fontSize: 14,
  wordWrap: 'on',
  minimapEnabled: false
});
const BACKEND_MAX_QUEUED_REQUESTS = 3;
const BACKEND_EDITOR_SAVE_DELAY = 1000;
const BACKEND_EDITOR_SYNC_IDLE_DELAY = 1000;
const BACKEND_CHAT_HISTORY_TOKEN_BUDGET = 4000;
const BACKEND_LOCAL_FILE_CACHE_MAX_COUNT = 256;
const BACKEND_LOCAL_FILE_CACHE_MAX_SIZE = 32 * 1024 * 1024;
const BACKEND_LOCAL_FILE_CACHE_IDLE_MS = 5 * 60 * 1000;
const BACKEND_LOCAL_FILE_CACHE_SWEEP_MS = 30 * 1000;
const BACKEND_LOCAL_DIRECTORY_POLL_BATCH_SIZE = 20;
const BACKEND_AI_CHANGE_SNAPSHOT_MAX_SIZE = 20 * 1024 * 1024;
const BACKEND_ATTACHMENT_MAX_FILE_SIZE = 5 * 1024 * 1024;
const BACKEND_ATTACHMENT_TOTAL_PROMPT_BYTES = 300 * 1024;
const BACKEND_SYNTAX_CHECK_MAX_FILE_SIZE = 256 * 1024;
const BACKEND_PROJECT_REFERENCE_MIME = 'application/x-aipro-project-path';
const BACKEND_INTERNAL_DRAG_MIME = 'application/x-aipro-internal-drag';
const BACKEND_MAX_OPEN_PROJECTS = 30;
const BACKEND_STREAM_CONTENT_IDLE_MS = 120000;
const BACKEND_GENERATION_CONTENT_CHUNK_TYPES = new Set([
  'file', 'delete_file', 'move_file', 'message', 'notice', 'complete', 'error'
]);
const BACKEND_NETWORK_IDLE_MESSAGE = '네트워크 연결이 끊겨 생성을 중단했습니다. 다시 시도해 주세요.';
const BACKEND_LLM_IDLE_MESSAGE = '모델 응답이 없어 생성을 중단했습니다. 다시 시도해 주세요.';
const SPRING_BOOT_VERSION = '4.1.0';
let backendCodingDbPromise = null;
const BACKEND_BINARY_EXTENSIONS = new Set([
  'pyc', 'pyo', 'class', 'jar', 'zip', 'gz', 'bin', 'db', 'sqlite', 'sqlite3',
  'exe', 'dll', 'so', 'dylib',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'pdf', 'woff', 'woff2', 'ttf', 'eot'
]);
const BACKEND_IGNORED_DIRECTORIES = new Set([
  '.git', '.tmp', 'node_modules', '.next', '.nuxt', '.cache', 'coverage', '__pycache__',
  'dist', 'build', 'target', '.venv', 'venv', 'vendor', 'out'
]);
const BACKEND_PROTECTED_FOLDERS = new Set(['.claude', '.codex', '.idea']);
const BACKEND_PROJECT_FILE_PROTECTION_ENABLED = false;
const BACKEND_PRIVATE_PROJECT_ENTRIES = new Set([
  '.ai-pro-coding', '.aws', '.ssh', '.netrc', '.npmrc', '.pypirc',
  'id_rsa', 'id_ed25519', 'credentials.json', 'appdata'
]);
window.BackendCodingProtectedPaths = Object.freeze({
  enabled: BACKEND_PROJECT_FILE_PROTECTION_ENABLED,
  folder(name) { return this.enabled && BACKEND_PROTECTED_FOLDERS.has(name.toLowerCase()); },
  file(name) { return this.enabled && (/^(?:\.env)(?:\.|$)/i.test(name) && name.toLowerCase() !== '.env.example'
    || /\.properties$/i.test(name)); },
  hidden(name) {
    const lower = name.toLowerCase();
    return lower === '.git' || lower.startsWith('.tmp') || BACKEND_PRIVATE_PROJECT_ENTRIES.has(lower)
      || (this.enabled && /^\.env/i.test(name) && lower !== '.env.example') || /\.(?:pem|key|p12|pfx)$/i.test(name);
  },
  blocks(path) {
    return path.split('/').some(name => this.folder(name) || this.file(name) || this.hidden(name));
  }
});
const BACKEND_DEFAULT_LAYOUT = {
  sidebarWidth: 240,
  chatWidth: 400,
  logHeight: 0,
  logExpandedHeight: 200,
  editorMinWidth: 360,
  resizerSize: 2,
  collapseThreshold: 50
};

function captureBackendImageViewportCenter(viewport, image) {
  if (!viewport || !image) return null;
  const center = () => {
    const bounds = viewport.getBoundingClientRect();
    return {
      x: bounds.left + viewport.clientLeft + viewport.clientWidth / 2,
      y: bounds.top + viewport.clientTop + viewport.clientHeight / 2
    };
  };
  const initial = image.getBoundingClientRect();
  if (!initial.width || !initial.height) return null;
  const origin = center();
  const x = Math.max(0, Math.min(1, (origin.x - initial.left) / initial.width));
  const y = Math.max(0, Math.min(1, (origin.y - initial.top) / initial.height));
  return () => {
    if (!image.isConnected || !viewport.contains(image)) return;
    const bounds = image.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const target = center();
    viewport.scrollLeft += bounds.left + x * bounds.width - target.x;
    viewport.scrollTop += bounds.top + y * bounds.height - target.y;
  };
}

function getBackendDefaultModel(list, apiDefaultModelId) {
  if (!list || list.length === 0) return null;
  const preferred = list.find(model => BACKEND_DEFAULT_MODEL_IDS.includes(model.model));
  if (preferred) return preferred;
  // 클로드 하이쿠 4.5가 없으면 채팅과 동일한 원래 기본모델(API 기본값) 사용
  if (apiDefaultModelId) {
    const apiModel = list.find(model => model.model === apiDefaultModelId);
    if (apiModel) return apiModel;
  }
  return list[0];
}

function selectBackendTextAttachmentContent(content, prompt, fileName, maxChars) {
  if (content.length <= maxChars) return content;

  const ignoredTerms = new Set(['파일', '코드', '내용', '첨부', '수정', '추가', '변경', '해줘', '만들어', 'file', 'code', 'the', 'and']);
  const terms = ((prompt || '').match(/[A-Za-z0-9_$.-]{3,}|[가-힣]{2,}/g) || [])
    .map(term => term.toLowerCase())
    .filter(term => !ignoredTerms.has(term));
  if (/\.log$/i.test(fileName || '')) {
    terms.push('error', 'exception', 'failed', 'fatal', 'traceback', '오류', '실패');
  }

  const chunks = [];
  const chunkSize = 4000;
  for (let start = 0; start < content.length; start += chunkSize) {
    const end = Math.min(content.length, start + chunkSize);
    const text = content.slice(start, end);
    const lowered = text.toLowerCase();
    let score = 0;
    for (const term of terms) {
      let offset = 0;
      while ((offset = lowered.indexOf(term, offset)) !== -1) {
        score += 10;
        offset += term.length;
      }
    }
    if (start === 0) score += 2;
    if (end === content.length) score += /\.log$/i.test(fileName || '') ? 8 : 2;
    chunks.push({ index: chunks.length, text, score });
  }

  const selectedIndexes = new Set([0, chunks.length - 1]);
  let selectedLength = chunks[0].text.length + (chunks.length > 1 ? chunks[chunks.length - 1].text.length : 0);
  const candidates = chunks.slice(1, -1).sort((left, right) => right.score - left.score || left.index - right.index);
  for (const chunk of candidates) {
    if (selectedLength + chunk.text.length > maxChars) continue;
    selectedIndexes.add(chunk.index);
    selectedLength += chunk.text.length;
  }

  const selected = Array.from(selectedIndexes).sort((left, right) => left - right);
  const parts = [];
  selected.forEach((index, position) => {
    if (position && index > selected[position - 1] + 1) {
      parts.push('\n... [관련성이 낮은 구간 생략] ...\n');
    }
    parts.push(chunks[index].text);
  });
  return parts.join('').slice(0, maxChars);
}

function limitBackendUtf8Text(content, maxBytes) {
  const encoder = new TextEncoder();
  if (encoder.encode(content).length <= maxBytes) return content;
  let low = 0;
  let high = content.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (encoder.encode(content.slice(0, middle)).length <= maxBytes) low = middle;
    else high = middle - 1;
  }
  return content.slice(0, low);
}

const BACKEND_TEMPLATES = {
  php: {
    laravel: [
      { path: 'composer.json', content: JSON.stringify({name: 'app/laravel-project', type: 'project',
        require: {php: '^8.3', 'ext-openssl': '*', 'ext-mbstring': '*', 'ext-fileinfo': '*', 'laravel/framework': '^13.0'},
        autoload: {'psr-4': {'App\\': 'app/'}}, config: {'sort-packages': true, 'preferred-install': 'dist'},
        'minimum-stability': 'stable', 'prefer-stable': true}, null, 2) + '\n' },
      { path: 'artisan', content: "<?php\n\ndefine('LARAVEL_START', microtime(true));\nrequire __DIR__.'/vendor/autoload.php';\n$application = require __DIR__.'/bootstrap/app.php';\nexit($application->handleCommand(new Symfony\\Component\\Console\\Input\\ArgvInput()));\n" },
      { path: 'bootstrap/app.php', content: "<?php\n\nreturn Illuminate\\Foundation\\Application::configure(basePath: realpath(__DIR__.'/..'))\n    ->withRouting(web: __DIR__.'/../routes/web.php', health: '/up')\n    ->withMiddleware(function (Illuminate\\Foundation\\Configuration\\Middleware $middleware): void {})\n    ->withExceptions(function (Illuminate\\Foundation\\Configuration\\Exceptions $exceptions): void {})\n    ->create();\n" },
      { path: 'bootstrap/providers.php', content: "<?php\n\nreturn [App\\Providers\\AppServiceProvider::class];\n" },
      { path: 'app/Providers/AppServiceProvider.php', content: "<?php\n\nnamespace App\\Providers;\n\nclass AppServiceProvider extends \\Illuminate\\Support\\ServiceProvider\n{\n    public function register(): void {}\n    public function boot(): void {}\n}\n" },
      { path: 'public/index.php', content: "<?php\n\ndefine('LARAVEL_START', microtime(true));\n$maintenance = __DIR__.'/../storage/framework/maintenance.php';\nif (is_file($maintenance)) require $maintenance;\nrequire __DIR__.'/../vendor/autoload.php';\n$application = require __DIR__.'/../bootstrap/app.php';\n$application->handleRequest(Illuminate\\Http\\Request::capture());\n" },
      { path: 'config/app.php', content: "<?php\n\nreturn [\n    'name' => env('APP_NAME', 'Laravel Project'),\n    'env' => env('APP_ENV', 'local'),\n    'debug' => (bool) env('APP_DEBUG', false),\n    'url' => env('APP_URL', 'http://127.0.0.1'),\n    'timezone' => 'UTC',\n    'locale' => 'ko',\n    'fallback_locale' => 'en',\n    'key' => env('APP_KEY'),\n    'cipher' => 'AES-256-CBC',\n];\n" },
      { path: 'routes/web.php', content: "<?php\n\nIlluminate\\Support\\Facades\\Route::get('/', fn () => view('welcome'));\n" },
      { path: 'resources/views/welcome.blade.php', content: '<!doctype html>\n<html lang="ko">\n<head><meta charset="UTF-8"><title>Laravel Project</title></head>\n<body><h1>Laravel 프로젝트</h1><p>Laravel {{ app()->version() }}</p></body>\n</html>\n' },
      { path: '.env.example', content: 'APP_NAME="Laravel Project"\nAPP_ENV=local\nAPP_KEY=\nAPP_DEBUG=true\nAPP_URL=http://127.0.0.1\nSESSION_DRIVER=array\nCACHE_STORE=array\nQUEUE_CONNECTION=sync\nLOG_CHANNEL=stderr\n' },
      { path: '.gitignore', content: '/vendor/\n/.env\n/node_modules/\n/bootstrap/cache/*.php\n/storage/*.key\n' },
      { path: '.aiprocode/ignore', content: 'bootstrap/cache/*.php\nstorage/logs/\nstorage/framework/sessions/\nstorage/framework/views/*.php\n' },
      ...['bootstrap/cache', 'storage/framework/cache/data', 'storage/framework/sessions', 'storage/framework/views', 'storage/logs'].map(path => ({path: path + '/.gitignore', content: '*\n!.gitignore\n'})),
      { path: 'README.md', content: '# Laravel Project\n\nLaravel 13 / PHP 8.3 이상과 Composer가 필요합니다.\n\n로컬 폴더 연결 후 미리보기 고급 설정에서 PHP·Composer 경로를 확인하세요.\n실행 버튼을 누르면 Composer 의존성 설치 → 필요한 .env·키 초기 설정 → 서버 실행을 자동으로 진행합니다. 고급 설정에서 각 준비 작업을 따로 실행할 수도 있습니다.\n\n도구 자동 준비는 Windows x64 연결 프로그램 1.3.74 이상에서 지원합니다. PHP·Composer가 없으면 프로젝트와 나란한 tools 폴더에 준비합니다. 초기 설정은 기존 .env와 APP_KEY를 보존하며 DB 마이그레이션은 실행하지 않습니다.\n기본 화면은 DB와 Node 없이 동작합니다. 기존 프로젝트의 DB·Vite 자산은 해당 프로젝트 절차로 준비하세요.\nComposer install은 잠금 파일이 있으면 그 버전을 사용하며 잠금 파일이 없으면 새로 만듭니다. 스크립트·플러그인은 명시적으로 허용한 경우에만 실행합니다.\n\n수동 실행:\n```bash\ncomposer install --no-interaction --no-scripts --no-plugins\n# .env.example을 새 .env로 복사 (기존 파일 보존)\n# APP_KEY가 비어 있는 경우에만 실행\nphp artisan key:generate\nphp artisan serve --host=127.0.0.1 --port=8080 --no-reload\n```\n\n문서: https://laravel.com/docs/13.x\n' }
    ],
    plain: [
      { path: 'public/index.php', content: "<?php\n\nheader('Content-Type: text/html; charset=UTF-8');\n?>\n<!doctype html>\n<html lang=\"ko\">\n<head>\n  <meta charset=\"UTF-8\">\n  <title>PHP Project</title>\n</head>\n<body>\n  <h1><?= htmlspecialchars('Hello, world!', ENT_QUOTES, 'UTF-8') ?></h1>\n</body>\n</html>\n" },
      { path: 'README.md', content: '# PHP Project\n\nPC에 설치된 PHP CLI로 프로젝트 루트에서 실행하세요.\n\n```bash\nphp -S 127.0.0.1:8080 -t public\n```\n\n브라우저에서 http://127.0.0.1:8080/ 을 엽니다. 내장 서버는 로컬 개발용입니다.\nAI Pro Coding에서는 로컬 폴더를 연결하고 미리보기의 실행 버튼을 사용할 수 있습니다. Windows x64 연결 프로그램 1.3.74 이상은 PHP CLI가 없으면 프로젝트와 나란한 tools/php에 자동 준비합니다. 고급 설정의 실행 환경에서 실제 PHP·ini·확장 모듈을 확인할 수 있습니다.\n' }
    ]
  },
  python: {
    plain: [
      {
        path: 'main.py',
        content: `def main():
    print("Hello, world!")


if __name__ == "__main__":
    main()
`
      },
      { path: 'README.md', content: '# Python Project\n\nRun:\n\n```bash\npython main.py\n```\n' }
    ],
    fastapi: [
      {
        path: 'main.py',
        content: `from fastapi import FastAPI

app = FastAPI(title="Backend Vibe Coding API")


@app.get("/health")
def health():
    return {"status": "ok"}
`
      },
      { path: 'requirements.txt', content: 'fastapi\nuvicorn[standard]\n' },
      { path: 'README.md', content: '# FastAPI Project\n\nRun:\n\n```bash\nuvicorn main:app --reload\n```\n' }
    ],
    flask: [
      {
        path: 'app.py',
        content: `from flask import Flask, jsonify

app = Flask(__name__)


@app.get("/health")
def health():
    return jsonify(status="ok")


if __name__ == "__main__":
    app.run(debug=True)
`
      },
      { path: 'requirements.txt', content: 'flask\n' },
      { path: 'README.md', content: '# Flask Project\n\nRun:\n\n```bash\npython app.py\n```\n' }
    ],
    django: [
      {
        path: 'manage.py',
        content: `import os
import sys


if __name__ == "__main__":
    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "backendvibe.settings")
    from django.core.management import execute_from_command_line

    execute_from_command_line(sys.argv)
`
      },
      { path: 'backendvibe/__init__.py', content: '' },
      {
        path: 'backendvibe/settings.py',
        content: `from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
SECRET_KEY = "django-insecure-change-me"
DEBUG = True
ALLOWED_HOSTS = []
INSTALLED_APPS = []
MIDDLEWARE = []
ROOT_URLCONF = "backendvibe.urls"
TEMPLATES = []
WSGI_APPLICATION = "backendvibe.wsgi.application"
DATABASES = {
    "default": {
        "ENGINE": "django.db.backends.sqlite3",
        "NAME": BASE_DIR / "db.sqlite3",
    }
}
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"
`
      },
      {
        path: 'backendvibe/urls.py',
        content: `from django.http import HttpResponse, JsonResponse
from django.urls import path


def health(request):
    return JsonResponse({"status": "ok"})


def home(request):
    return HttpResponse('<!doctype html><html lang="ko"><head><meta charset="utf-8">'
                        '<title>Django 미리보기</title></head><body><h1>Django 프로젝트가 실행 중입니다.</h1></body></html>')


urlpatterns = [path("", home), path("health", health)]
`
      },
      {
        path: 'backendvibe/wsgi.py',
        content: `import os

from django.core.wsgi import get_wsgi_application

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "backendvibe.settings")
application = get_wsgi_application()
`
      },
      { path: 'requirements.txt', content: 'django\n' },
      { path: 'README.md', content: '# Django Project\n\nRun:\n\n```bash\npython manage.py runserver\n```\n' }
    ]
  },
  java: {
    springboot: [
      {
        path: 'pom.xml',
        content: `<project xmlns="http://maven.apache.org/POM/4.0.0"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>backend-vibe</artifactId>
  <version>0.0.1-SNAPSHOT</version>
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>${SPRING_BOOT_VERSION}</version>
  </parent>
  <properties>
    <java.version>17</java.version>
  </properties>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-web</artifactId>
    </dependency>
  </dependencies>
  <build>
    <plugins>
      <plugin>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-maven-plugin</artifactId>
      </plugin>
    </plugins>
  </build>
</project>
`
      },
      {
        path: 'src/main/java/com/example/backendvibe/BackendVibeApplication.java',
        content: `package com.example.backendvibe;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class BackendVibeApplication {
    public static void main(String[] args) {
        SpringApplication.run(BackendVibeApplication.class, args);
    }
}
`
      },
      {
        path: 'src/main/java/com/example/backendvibe/HealthController.java',
        content: `package com.example.backendvibe;

import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class HealthController {
    @GetMapping("/health")
    public Map<String, String> health() {
        return Map.of("status", "ok");
    }
}
`
      }
    ],
    console: [
      {
        path: 'src/Main.java',
        content: `public class Main {
    public static void main(String[] args) {
        System.out.println("Hello backend vibe coding");
    }
}
`
      },
      { path: 'README.md', content: '# Java Console Project\n\nRun:\n\n```bash\njavac src/Main.java\njava -cp src Main\n```\n' }
    ]
  }
};


// Shared module namespace; scripts load before the small app entry.
window.BackendCodingModules = Object.create(null);
