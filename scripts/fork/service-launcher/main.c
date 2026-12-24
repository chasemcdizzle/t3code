// launchd's program for the T3 background service on this Mac. macOS attributes the server and
// everything it starts to this app, so privacy grants given to it outlive every t3 version.
// It must start the t3 binary as a child: exec would make that binary the grant holder instead.

#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <spawn.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static const int FORWARDED[] = {SIGTERM, SIGINT, SIGHUP, SIGQUIT};
static volatile sig_atomic_t child = 0;

static void forward(int signal) {
  if (child > 0) kill(child, signal);
}

// The version becomes a path component, so anything that could leave the directory is refused.
static bool is_version(const char *text) {
  return text[0] != '\0' && text[0] != '.' && strstr(text, "..") == NULL &&
         text[strspn(text, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-_+")] == '\0';
}

static bool active_version(const char *home, char version[256]) {
  char path[PATH_MAX], state[65536];
  snprintf(path, sizeof path, "%s/runtime/service-state.json", home);
  FILE *file = fopen(path, "r");
  if (file == NULL) return false;
  state[fread(state, 1, sizeof state - 1, file)] = '\0';
  fclose(file);
  const char *key = strstr(state, "\"activeVersion\"");
  return key != NULL && sscanf(key, "\"activeVersion\" : \"%255[^\"]\"", version) == 1 && is_version(version);
}

int main(int argc, char **argv) {
  char home[PATH_MAX], version[256], program[PATH_MAX];
  const char *custom = getenv("T3CODE_HOME");
  const char *user = getenv("HOME");
  if (custom != NULL && custom[0] == '/') snprintf(home, sizeof home, "%s", custom);
  else snprintf(home, sizeof home, "%s/.t3", user != NULL ? user : "");

  // Without a readable state, upstream's own launcher copy can still start and repair the service.
  bool found = active_version(home, version);
  if (found) {
    snprintf(program, sizeof program, "%s/runtime/versions/%s/t3", home, version);
    found = access(program, X_OK) == 0;
  }
  if (!found) snprintf(program, sizeof program, "%s/runtime/launcher/t3", home);

  if (argc == 2 && strcmp(argv[1], "--print-target") == 0) {
    puts(program);
    return access(program, X_OK) == 0 ? 0 : 1;
  }

  // Signals wait until the child exists, so a stop during startup still reaches it.
  sigset_t forwarded, previous;
  sigemptyset(&forwarded);
  struct sigaction action = {.sa_handler = forward};
  for (size_t i = 0; i < sizeof FORWARDED / sizeof *FORWARDED; i++) sigaddset(&forwarded, FORWARDED[i]);
  sigprocmask(SIG_BLOCK, &forwarded, &previous);
  for (size_t i = 0; i < sizeof FORWARDED / sizeof *FORWARDED; i++) sigaction(FORWARDED[i], &action, NULL);

  posix_spawnattr_t attributes;
  posix_spawnattr_init(&attributes);
  posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETSIGMASK);
  posix_spawnattr_setsigmask(&attributes, &previous);
  char *arguments[] = {program, "__service-launcher", NULL};
  pid_t pid = 0;
  int error = posix_spawn(&pid, program, NULL, &attributes, arguments, environ);
  if (error != 0) {
    fprintf(stderr, "T3ServiceLauncher: cannot start %s: %s\n", program, strerror(error));
    return 1;
  }
  child = pid;
  sigprocmask(SIG_SETMASK, &previous, NULL);

  int status = 0;
  while (waitpid(pid, &status, 0) < 0) {
    if (errno != EINTR) return 1;
  }
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}
