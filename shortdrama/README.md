# Shortdrama Studio

AI 숏드라마 제작용 로컬 웹앱. Claude 채팅에서 기획 → 앱에서 레퍼런스·이미지·영상 생성·검수 → 9:16 MP4 내보내기.
외부 의존성 없음 (Node 20.11+, FFmpeg/ffprobe 필요).

```bash
cd shortdrama
npm start            # http://localhost:4800  (원격 커넥터 전용 포트 4801)
npm test             # 백엔드 통합 테스트 (mock 공급사, FFmpeg 사용)
```

데이터는 `data/`(gitignore)에 저장됩니다. API 키는 `data/settings.json`(0600)에만 있고 화면·API 응답·Claude 연결 어디로도 나가지 않습니다. `OPENAI_API_KEY`, `FAL_KEY` 환경변수도 인식합니다.

## 화면 흐름
프로젝트 열기 → **Claude 요청** 검토·적용 → **레퍼런스** 확인 → **작업**(왼쪽 컷 목록 / 가운데 큰 미리보기·버전 / 오른쪽 프롬프트·레퍼런스·생성 설정) → 버전 선택 → **내보내기**.

## 기능 현황 (검증 수준 구분)

| 기능 | 상태 | 검증 |
|---|---|---|
| JSON 가져오기 (snake_case/한글 키 허용) | 구현 | 자동 테스트 |
| MCP 서버: 읽기 + 요청 전송(`submit_project`, `propose_reorder`, `propose_cut_edits`) | 구현 | 자동 테스트(JSON-RPC 직접 호출) |
| 요청 적용 시 순서·길이만 변경, 이미지·영상·버전 이력 유지 | 구현 | 자동 테스트 |
| 원격 커넥터(전용 포트 + 비밀 토큰 URL, 토큰 재발급) | 구현 | 로컬 테스트만. **실제 Claude 웹/앱 세션·터널 미검증** |
| 다중 컷 동시 생성 (한도 1~20, 기본 6), 생성 전 확인창·예상 비용, 컷별 상태, 실패만 재실행 | 구현 | mock 공급사로 자동 테스트 + 브라우저 점검 |
| 버전 이력, 버전 선택, 파일 교체(새 버전으로 추가) | 구현 | 자동 테스트 |
| 레퍼런스 라이브러리(캐릭터 C·배경 B·목소리 V), 샷 리스트 refs 자동 연결 | 구현 | 브라우저 점검. 이미지 생성 시 레퍼런스 이미지를 `images/edits`에 입력 |
| 9:16 MP4 내보내기(초안 540x960 / 720 / 1080), 컷 길이 적용, 원본 오디오+BGM 믹스 | 구현 | 자동 테스트(ffprobe로 해상도·길이·오디오 확인). **API 키 불필요** |
| OpenAI GPT Image 호출 | 구현 | **실제 키로 미검증** (`gpt-image-1.5`, edits/generations) |
| fal.ai Seedance 1.5 Pro 이미지→영상 호출 | 구현 | **실제 키로 미검증**. 이 개발 환경에서 fal.ai 문서에 접근하지 못해 필드명(`image_url`, `duration`(문자열), `resolution`, `generate_audio`)과 허용 길이(4~12초)는 검색 결과·기억 기반 가정 |
| 예상 비용 | 추정 | 설정의 단가는 **임의 기본값**. 공급사 요금표로 직접 수정 |
| 인증 없는 원격 노출, OAuth | 미구현 | 아래 참고 |

## Claude 연결

| 방식 | 설정 |
|---|---|
| Claude Code | `claude mcp add --transport http shortdrama http://127.0.0.1:4800/mcp` (이 컴퓨터 전용) |
| Claude Desktop (로컬) | `mcpServers`에 `node <경로>/scripts/mcp-stdio.js` 추가 (앱이 실행 중이어야 함) |
| **Claude 웹/앱 커스텀 커넥터** | 설정 탭 안내대로 터널을 4801 포트에 연결 → 공개 주소 저장 → 표시된 URL을 '커스텀 커넥터 추가'에 붙여넣기 |

웹 Claude는 Anthropic 서버가 URL을 호출하므로 **공개 HTTPS 주소가 필요**합니다(예: `cloudflared tunnel --url http://127.0.0.1:4801`). 보안 설계:
- 제작 UI·API·API 키는 `127.0.0.1:4800`에만 있고 Host/Origin 검사를 합니다. 터널에는 **4801만** 연결하세요. 이 포트는 `/mcp/<토큰>` 외에는 404입니다.
- 토큰은 URL 경로(또는 `Authorization: Bearer`)로 전달, 상수시간 비교, 실패 20회/분 제한, 설정에서 즉시 재발급·비활성화.
- Claude가 할 수 있는 일: 프로젝트·레퍼런스 읽기, 요청 보내기. **할 수 없는 일**: 생성 실행(과금), 키 조회, 삭제. 요청은 앱에서 사용자가 적용해야 반영됩니다.
- 한계: 토큰이 URL에 있어 터널 제공자 로그에 남을 수 있습니다. 정식 OAuth(커넥터 표준 인증)는 미구현이며, 앱을 외부에 상시 배포할 계획이면 OAuth를 먼저 붙이세요. 터널을 끄면 연결도 끊깁니다.

### Claude 채팅에 줄 안내 (프로젝트 지침으로 붙여넣기)
> shortdrama MCP가 연결돼 있다. 기획이 끝나면 `submit_project`로 컷(duration, dialogue, imagePrompt, videoPrompt, refs)을 보내라. 기존 작업 수정 전에는 `get_project`로 현재 상태를 읽고 `propose_reorder`/`propose_cut_edits`로 제안하라. refs는 `list_references`의 ID(C1, B1…)만 써라. 생성은 내가 앱에서 한다.

## 검토 결과 (미구현·별도 검토 항목)

**캐릭터 목소리 고정** — 현재 Seedance 연동은 목소리 파일을 입력받지 않음(앱은 파일을 저장만 함). 후보(모두 미검증, 적용 전 공식 문서·품질 확인 필요):
1. TTS/보이스 클론(예: ElevenLabs)으로 대사 음성을 만든 뒤, 영상은 `generate_audio` 끄고 생성 → 내보내기에서 컷 위에 합성. 립싱크는 맞지 않을 수 있음.
2. 오디오 입력을 받는 아바타/립싱크 계열 모델(음성→영상)로 대사 컷만 처리. 모델별 지원 여부 확인 필요.
3. 영상 생성 후 음성 변환(voice conversion)으로 목소리만 통일 — 감정·립싱크 보존은 시험 필요.
권장 순서: 3→1 중 한 컷으로 품질 시험 후 결정. 앱 쪽 확장 지점은 `jobs.js`(생성)와 `exporter.js`(오디오 합성).

**AI 업스케일러** — 480p 초안을 1080p로 키우는 방식은 FFmpeg `scale`(현재)보다 화질이 좋을 수 있으나 컷당 추가 비용/시간이 들고 얼굴·텍스트 왜곡 위험이 있어, 확정 컷에만 적용하는 'export 전 선택 단계'로 붙이는 것이 현실적입니다. 직접 1080p 생성 단가와 비교해야 하므로 공급사 요금 확인 후 결정하세요. (미구현)

## 구조
`src/store.js` 저장소 · `proposals.js` Claude 요청 검증/적용 · `mcp.js` MCP(JSON-RPC) · `jobs.js` 동시성 큐 · `providers.js` OpenAI/fal/mock · `exporter.js` FFmpeg · `server.js` HTTP(앱 포트 + 커넥터 포트) · `public/` UI.
