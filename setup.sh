#!/usr/bin/env bash
# Автоматическая настройка ИИ и облачного сохранения для «Дневника тренировок».
# Создаёт в вашем Yandex Cloud: сервисный аккаунт, API-ключ, бакет и функцию.
# Запуск из папки репозитория:  bash setup.sh
# Нужно заранее: платёжный аккаунт Yandex Cloud и утилита yc, настроенная командой `yc init`.
# Скрипт можно запускать повторно: уже созданное он переиспользует.

set -euo pipefail

NAME="fitlog-ai"
ROLES="ai.languageModels.user ai.vision.user storage.uploader"

say()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\n\033[31mОшибка: %s\033[0m\n' "$*" >&2; exit 1; }
json_id() { sed -n 's/^ *"id": *"\([^"]*\)".*/\1/p' | head -1; }

cd "$(dirname "$0")"
[ -f function/index.js ] || fail "не найден function/index.js. Запустите скрипт из папки репозитория."

# ---------- проверки ----------
if ! command -v yc >/dev/null 2>&1; then
  fail "не установлена утилита yc. Установите:
  curl -sSL https://storage.yandexcloud.net/yandexcloud-yc/install.sh | bash
затем перезапустите терминал, выполните  yc init  и запустите скрипт снова."
fi
command -v zip >/dev/null 2>&1 || fail "не найдена команда zip. Установите её и запустите скрипт снова."

FOLDER_ID="$(yc config get folder-id 2>/dev/null || true)"
[ -n "$FOLDER_ID" ] || fail "yc не настроен. Выполните  yc init , выберите облако и каталог, затем запустите скрипт снова."
say "Каталог: $FOLDER_ID"

# ---------- сервисный аккаунт ----------
say "1/6 Сервисный аккаунт $NAME"
SA_ID="$(yc iam service-account get --name "$NAME" --format json 2>/dev/null | json_id || true)"
if [ -z "$SA_ID" ]; then
  SA_ID="$(yc iam service-account create --name "$NAME" --format json | json_id)"
  echo "создан: $SA_ID"
else
  echo "уже есть: $SA_ID"
fi

say "2/6 Роли: $ROLES"
for role in $ROLES; do
  if yc resource-manager folder add-access-binding --id "$FOLDER_ID" --role "$role" --subject "serviceAccount:$SA_ID" >/dev/null 2>&1; then
    echo "выдана: $role"
  else
    echo "уже была или выдана ранее: $role"
  fi
done

# ---------- API-ключ ----------
say "3/6 API-ключ"
API_KEY="$(yc iam api-key create --service-account-id "$SA_ID" \
  --scopes yc.ai.foundationModels.execute,yc.ai.vision.execute \
  --description "fitlog app" --format yaml | sed -n 's/^secret: *//p')"
[ -n "$API_KEY" ] || fail "не удалось создать API-ключ."
echo "создан"

# ---------- бакет ----------
BUCKET="fitlog-${FOLDER_ID}"
say "4/6 Бакет $BUCKET"
if yc storage bucket get --name "$BUCKET" >/dev/null 2>&1; then
  echo "уже есть"
else
  yc storage bucket create --name "$BUCKET" --max-size 1073741824 >/dev/null
  echo "создан"
fi

# ---------- функция ----------
say "5/6 Функция $NAME"
FN_ID="$(yc serverless function get --name "$NAME" --format json 2>/dev/null | json_id || true)"
if [ -z "$FN_ID" ]; then
  FN_ID="$(yc serverless function create --name "$NAME" --format json | json_id)"
  echo "создана: $FN_ID"
else
  echo "уже есть: $FN_ID"
fi
yc serverless function allow-unauthenticated-invoke --id "$FN_ID" >/dev/null
echo "сделана публичной"

APP_PASSWORD="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 16 || true)"

say "6/6 Загружаю код функции"
TMP="$(mktemp -d)"
( cd function && zip -q "$TMP/function.zip" index.js )
yc serverless function version create \
  --function-id "$FN_ID" \
  --runtime nodejs22 \
  --entrypoint index.handler \
  --memory 128m \
  --execution-timeout 60s \
  --source-path "$TMP/function.zip" \
  --service-account-id "$SA_ID" \
  --environment "API_KEY=$API_KEY,FOLDER_ID=$FOLDER_ID,APP_PASSWORD=$APP_PASSWORD" \
  --mount "type=object-storage,mount-point=data,bucket=$BUCKET,mode=rw" >/dev/null
rm -rf "$TMP"
echo "готово"

URL="https://functions.yandexcloud.net/$FN_ID"

say "Проверка"
CHECK="$(curl -s -m 30 -X POST "$URL" -H 'Content-Type: application/json' -d "{\"password\":\"$APP_PASSWORD\",\"action\":\"load\"}" || true)"
case "$CHECK" in
  *'"data"'*) echo "функция и хранилище работают" ;;
  *) echo "функция ответила: $CHECK"
     echo "Если ответа нет, подождите минуту: новая версия иногда стартует не сразу." ;;
esac

cat <<EOF

============================================================
Всё готово. Вставьте эти два значения в приложение
(шестерёнка → «Адрес функции» и «Пароль»), затем «Проверить связь».

  Адрес функции:  $URL
  Пароль:         $APP_PASSWORD

Сохраните их в заметках. Пароль нигде больше не записан.
============================================================
EOF
