# 백업

백업은 세 겹으로 되어 있습니다.

| 겹 | 내용 | 보관 | 지켜 주는 상황 |
|---|---|---|---|
| 1. 서버 자동 백업 | 서버가 하루 한 번 DB 전체를 `/data/backups/pharmacy-날짜.db`로 만듦 | 최근 14개 | 실수로 잘못 고치거나 지웠을 때 |
| 2. GitHub 암호화 보관 | GitHub Actions가 매일 새벽 3시에 서버에서 받아 **암호화**해 보관 | 90일 | 서버·볼륨이 통째로 망가졌을 때 |
| 3. 직접 받기 | 설정 → "백업 파일 받기" | 받은 곳(약국 PC 등) | 위 둘과 별개로 한 번 더 |

설정 화면의 "백업과 엑셀 내보내기" 카드에서 1번과 2번의 현황(마지막 백업 날짜 등)을 볼 수 있습니다.
서버가 잠들어 있으면 1번은 그날 처음 접속했을 때 만들어집니다 (2번이 새벽에 서버를 깨우므로 보통 그때 만들어집니다).

## GitHub 암호화 보관 설정 (한 번만)

> **먼저 저장소를 비공개(private)로 바꾸세요.** 저장소 Settings → General → 맨 아래 Danger Zone → Change visibility → Make private.
> 공개 저장소에서는 로그인한 누구나 보관된 파일(암호화된 것)을 내려받을 수 있습니다. 암호가 충분히 길면 열 수 없지만,
> 환자 정보가 든 파일을 아무나 받아 갈 수 있는 곳에 둘 이유가 없습니다. (비공개 저장소여도 암호화는 그대로 유지됩니다.)
> BACKUP_PASSPHRASE는 아래처럼 `openssl rand -hex 32`로 만든 **긴 무작위 값**을 쓰세요. 사람이 외우기 쉬운 짧은 단어는 쓰지 마세요.

### 1. 비밀값 두 개 만들기
- **BACKUP_TOKEN**: GitHub가 서버에서 백업을 받아 갈 때 쓰는 열쇠 (32자 이상). 아무 긴 문자열이면 됩니다.
- **BACKUP_PASSPHRASE**: 백업 파일을 잠그는 비밀번호. **이걸 잃어버리면 보관된 백업을 열 수 없습니다.**
  약국 PC나 비밀번호 관리 앱 등 GitHub와 **다른 곳에도** 반드시 적어 두세요.

터미널에서 만들려면 (Windows는 Git Bash 또는 PowerShell):
```bash
openssl rand -hex 32
```
두 번 실행해서 하나는 BACKUP_TOKEN, 하나는 BACKUP_PASSPHRASE로 쓰면 됩니다 (이 값들은 채팅·메일·문서에 붙여 넣지 마세요).

### 2. 서버(Fly)에 BACKUP_TOKEN 등록
```bash
fly secrets set BACKUP_TOKEN=만든값 -a vnfmsdirrnr-1102
```
서버가 자동으로 다시 시작되고, 이때부터 `/api/backup/export` 주소가 이 열쇠로만 열립니다 (열쇠를 등록하지 않으면 그 주소는 아예 닫혀 있습니다).

### 3. GitHub에 두 값 등록
저장소 Settings → Secrets and variables → Actions → New repository secret
- 이름 `BACKUP_TOKEN`: 2번에서 서버에 넣은 것과 **같은 값**
- 이름 `BACKUP_PASSPHRASE`: 암호화 비밀번호

### 4. 첫 실행으로 확인
저장소 Actions 탭 → "Encrypted Backup" → Run workflow. 초록색 체크가 뜨고 실행 화면 아래쪽 Artifacts에 `pharmacy-날짜.db.enc`가 보이면 성공입니다.
그다음부터는 매일 새벽 3시에 알아서 실행되고, 실패하면 GitHub가 메일로 알려 줍니다.

> 정해진 시각에 실행되는 워크플로는 저장소의 **기본 브랜치**에 있는 파일만 사용합니다. 기본 브랜치에 `.github/workflows/backup.yml`이 있어야 매일 실행됩니다.

## 복구하기

### A. 서버 안 자동 백업에서 되돌리기 (최근 14일)
```bash
fly ssh console -a vnfmsdirrnr-1102
ls /data/backups                      # 날짜별 백업 확인
```
되돌릴 날짜를 정한 뒤 (현재 DB는 먼저 따로 보관):
```bash
cp /data/pharmacy.db /data/before-restore.db
cp /data/backups/pharmacy-2026-12-10.db /data/pharmacy.db.new
rm -f /data/pharmacy.db-wal /data/pharmacy.db-shm
mv /data/pharmacy.db.new /data/pharmacy.db
exit
fly machine restart -a vnfmsdirrnr-1102
```

### B. GitHub에 보관된 백업에서 되돌리기 (최근 90일)
1. Actions 탭에서 원하는 날짜의 실행을 열고 Artifacts의 `pharmacy-날짜.db.enc`를 내려받습니다 (zip으로 받아지면 풉니다).
2. 암호를 풉니다 (비밀번호는 BACKUP_PASSPHRASE):
   ```bash
   openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -in pharmacy-2026-12-10.db.enc -out pharmacy.db
   ```
   비밀번호를 물어보면 입력합니다. 틀리면 `bad decrypt` 오류가 나고 파일이 만들어지지 않습니다.
3. 서버에 올립니다:
   ```bash
   fly ssh sftp shell -a vnfmsdirrnr-1102
   put pharmacy.db /data/pharmacy.db.new
   exit
   fly ssh console -a vnfmsdirrnr-1102 -C "sh -c 'cp /data/pharmacy.db /data/before-restore.db; rm -f /data/pharmacy.db-wal /data/pharmacy.db-shm; mv /data/pharmacy.db.new /data/pharmacy.db'"
   fly machine restart -a vnfmsdirrnr-1102
   ```
4. 접속해서 데이터가 맞는지 확인합니다. 문제가 있으면 `/data/before-restore.db`가 복구 직전 상태입니다.

복구는 데이터를 통째로 바꾸는 작업이니, 처음 하실 때는 혼자 하지 마시고 이 프로젝트를 도와주는 사람(또는 Claude)에게 같이 해 달라고 하세요.

## 참고
- 서버 설정 `BACKUP_DIR`(백업 폴더), `BACKUP_TOKEN`(외부 백업 열쇠)은 환경 변수입니다. 기본 백업 폴더는 DB와 같은 위치의 `backups`입니다.
- 백업 파일에는 장부 전체와 환자 정보가 들어 있습니다. GitHub에는 반드시 암호화된 파일만 올라가고, 복호화한 파일은 안전한 곳에서만 다루세요.
