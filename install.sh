#!/bin/sh
# Installs Daelder with Docker Compose, from the published image:
#
#   curl -fsSL https://raw.githubusercontent.com/JelmerIJff/daelder/main/install.sh | sh
#
# Makes a folder `daelder` in the current folder with docker-compose.yml, .env (random passwords)
# and backups/, starts the app and creates your user. It never overwrites or deletes anything: run it
# again and it only starts what is there. Optional settings, placed before `sh`:
#
#   DAELDER_DIR=~/books                   another folder
#   DAELDER_URL=http://localhost:3200     another port, or https://... behind a reverse proxy
#   DAELDER_VERSION=0.2.0                 stay on one version
#   DAELDER_EMAIL=... DAELDER_NAME=...    do not ask for them
set -eu

say() { printf '%s\n' "$*"; }
fail() { printf '\nError: %s\n' "$*" >&2; exit 1; }

# Asks on the terminal, because stdin is this script when it is piped into sh.
ask() {
  # In a subshell: a failed redirection of `:` would end the whole script.
  (: < /dev/tty) 2> /dev/null || fail "There is no terminal to ask for $2. Set $3 and run this again."
  answer=''
  while [ -z "$answer" ]; do
    printf '%s: ' "$1" > /dev/tty
    IFS= read -r answer < /dev/tty || fail 'Stopped.'
  done
}

create_user_hint() {
  say "  cd \"$dir\""
  say "  docker compose exec app $command create-user --email you@example.com --name \"Your Name\""
}

main() {
  source=https://raw.githubusercontent.com/JelmerIJff/daelder/main
  image="ghcr.io/jelmerijff/daelder:${DAELDER_VERSION:-latest}"
  url="${DAELDER_URL:-http://localhost:3100}"
  url="${url%/}"

  command -v curl > /dev/null || fail 'curl is not installed.'
  command -v docker > /dev/null || fail 'Docker is not installed. See https://docs.docker.com/get-started/get-docker/'
  docker info > /dev/null 2>&1 || fail 'Docker does not respond. Start Docker, or check that your user may use it (docker info).'
  docker compose version > /dev/null 2>&1 || fail 'Docker Compose is missing. See https://docs.docker.com/compose/install/'

  # Daelder was called Frugalbird first. Such an installation keeps its own folder, database and commands.
  if [ -z "${DAELDER_DIR:-}" ] && [ ! -s daelder/.env ] && docker volume inspect frugalbird-selfhost_pgdata > /dev/null 2>&1; then
    say 'Daelder is the new name of Frugalbird, and Frugalbird is installed on this computer already.'
    say 'There is nothing to install: your books stay where they are. To update, run this in the folder of that'
    say 'installation (usually called frugalbird):'
    say '  docker compose pull && docker compose up -d'
    say 'For a second, empty installation next to it, choose a folder and a port: DAELDER_DIR=daelder DAELDER_URL=http://localhost:3200'
    return
  fi

  mkdir -p "${DAELDER_DIR:-daelder}"
  cd "${DAELDER_DIR:-daelder}"
  dir=$(pwd)
  # Images from before the rename only know the command under its old name.
  command=daelder
  if grep -qs jelmerijff/frugalbird docker-compose.yml; then command=frugalbird; fi
  mkdir -p backups

  new=''
  if [ ! -s .env ]; then
    new=1
    # The database keeps the passwords it was made with, so a new .env does not fit an old database.
    project="${COMPOSE_PROJECT_NAME:-daelder-selfhost}"
    if docker volume inspect "${project}_pgdata" > /dev/null 2>&1; then
      fail "There is a Daelder database on this computer already, but no .env in $dir. Run this in the folder of that installation (DAELDER_DIR), or put its .env back."
    fi
    case "$url" in
      http://localhost:*) port="${url#http://localhost:}" ;;
      *) port=3100 ;;
    esac
    # Exit code 7: nothing listens there.
    code=0
    curl -s -o /dev/null --max-time 5 "http://127.0.0.1:$port/" || code=$?
    [ "$code" = 7 ] || fail "Port $port is in use. Choose another one, for example DAELDER_URL=http://localhost:3200"
    say ''
    email="${DAELDER_EMAIL:-}"
    if [ -z "$email" ]; then
      say 'Your e-mail address only identifies your account. Daelder never sends mail.'
      ask 'E-mail address' 'your e-mail address' DAELDER_EMAIL
      email=$answer
    fi
    name="${DAELDER_NAME:-}"
    if [ -z "$name" ]; then
      ask 'Your name' 'your name' DAELDER_NAME
      name=$answer
    fi
  fi

  if [ ! -s docker-compose.yml ]; then
    say 'Downloading docker-compose.yml...'
    curl -fsSL -o docker-compose.yml.new "$source/deploy/docker-compose.yml" || fail 'Could not download docker-compose.yml.'
    mv docker-compose.yml.new docker-compose.yml
  fi

  if [ -n "$new" ]; then
    say 'Downloading the image, about 400 MB...'
    docker pull -q "$image" < /dev/null > /dev/null || fail "Could not download $image."
    # Through a second file: a run that stops halfway must not leave a broken .env.
    (umask 077; docker run --rm "$image" init "$url" < /dev/null > .env.new) || { rm -f .env.new; fail 'Could not make the .env file.'; }
    [ -z "${DAELDER_VERSION:-}" ] || printf 'DAELDER_VERSION=%s\n' "$DAELDER_VERSION" >> .env.new
    mv .env.new .env
  fi

  say 'Starting Daelder...'
  docker compose up -d < /dev/null || fail "Daelder did not start. See what is wrong with: cd \"$dir\" && docker compose logs app db"

  # The containers run as user 1000. On Linux the folder belongs to whoever runs this.
  if ! docker compose exec -T app sh -c 'test -w /backups' < /dev/null; then
    if [ "$(id -u)" = 0 ]; then
      chown 1000 backups
    else
      say ''
      say 'No backups are made yet: the app may not write to the folder. Fix it with:'
      say "  sudo chown 1000 \"$dir/backups\""
    fi
  fi

  if [ -z "$new" ]; then
    say ''
    say "Daelder was installed in $dir already and is running. For a new sign-in link:"
    create_user_hint
    return
  fi

  if ! link=$(docker compose exec -T app daelder create-user --email "$email" --name "$name" < /dev/null); then
    say 'The app runs, but your user was not created. Try again with:' >&2
    create_user_hint >&2
    exit 1
  fi

  say ''
  say 'Daelder runs. Open this link in your browser to register your passkey (valid for 24 hours, works once):'
  say ''
  say "  $(printf '%s\n' "$link" | grep -o 'http[^ ]*')"
  say ''
  say "After that you sign in on $url"
  say "Installed in $dir. Keep a copy of .env and backups/ on another disk,"
  say 'and never run `docker compose down -v`: -v deletes your books.'
}

# In a function, so that a download that breaks off halfway runs nothing.
main
