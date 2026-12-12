// Taint flows for the tests of src/taint.ts, one function per case.
// The library is declared here and not included, so that every system gives the
// same statements: the macOS headers make stdin a macro of __stdinp, which the
// checker takes for no source, and snprintf one of __builtin___snprintf_chk.
typedef __SIZE_TYPE__ size_t;
typedef struct _IO_FILE FILE;
extern FILE *stdin;
char *getenv(const char *);
int system(const char *);
int atoi(const char *);
int snprintf(char *restrict, size_t, const char *restrict, ...);
// Without restrict on purpose. With the signature of the C standard clang 19's
// unix.StdCLibraryFunctions, a default checker, knows the function, and with a
// local array as the buffer it keeps only the path on which fgets() fails:
// nothing after `if (!fgets(buf, sizeof buf, stdin)) return;` is analyzed
// (llvm-project issue 115410; clang 18 follows both paths).
char *fgets(char *, int, FILE *);

static int table[16];
static int g_len;

int opaque(int);
void scrub(char *);
void peek(const char *);
void log_event(const char *);
int row_at(int);    // rows.c
void store_at(int); // rows.c

// A source, then a sink.
void t_env(void) {
  const char *cmd = getenv("T_CMD");
  if (cmd)
    system(cmd);
}

// A propagation to an argument and to the return value.
void t_copy(void) {
  char buf[64];
  const char *name = getenv("T_NAME");
  if (!name)
    return;
  snprintf(buf, sizeof buf, "ls %s", name);
  system(buf);
}

// Arithmetic and an inlined call are no steps; the sink is another checker's.
static int scale(int v) { return v * 4 + 1; }
int t_index(void) {
  const char *s = getenv("T_INDEX");
  int i = s ? atoi(s) : 0;
  return table[scale(i)];
}

// A call without a body: what it returns is a new symbol.
int t_lost(void) {
  const char *s = getenv("T_INDEX");
  int i = s ? atoi(s) : 0;
  int m = opaque(i);
  return table[m];
}

// The callee is in rows.c: lost without CTU, reported with it.
int t_ctu(void) {
  const char *s = getenv("T_INDEX");
  int i = s ? atoi(s) : 0;
  return table[row_at(i)];
}

// stdin is tainted where it is passed. Three iterations, one step per statement.
int t_loop(void) {
  char line[32];
  int total = 0;
  for (int i = 0; i < 3; i++) {
    if (!fgets(line, sizeof line, stdin))
      break;
    total += atoi(line);
  }
  return total;
}

// Two sources into one call.
void t_two(void) {
  char buf[128];
  const char *a = getenv("T_A");
  const char *b = getenv("T_B");
  if (!a || !b)
    return;
  snprintf(buf, sizeof buf, "%s %s", a, b);
  system(buf);
}

// One statement of a helper, inlined from two call sites.
static int to_int(const char *s) { return atoi(s); }
int t_sites(void) {
  const char *a = getenv("T_A");
  const char *b = getenv("T_B");
  if (!a || !b)
    return 0;
  int x = to_int(a);
  int y = to_int(b);
  return opaque(x) + opaque(y);
}

// A buffer the call may write to has a new value after it.
void t_scrub(void) {
  char buf[64];
  if (!fgets(buf, sizeof buf, stdin))
    return;
  scrub(buf);
  system(buf);
}

// One it may not write to keeps its value.
void t_peek(void) {
  char buf[64];
  if (!fgets(buf, sizeof buf, stdin))
    return;
  peek(buf);
  system(buf);
}

// A global has a new value after any call without a body.
int t_global(void) {
  const char *s = getenv("T_INDEX");
  if (!s)
    return 0;
  g_len = atoi(s);
  log_event("parsed");
  return table[g_len];
}

// The call takes the value and returns nothing: a step only when its body is known to be elsewhere.
void t_void(void) {
  const char *s = getenv("T_INDEX");
  if (!s)
    return;
  store_at(atoi(s));
}

// A struct's fields.
struct request {
  int len;
  const char *raw;
};
int t_field(void) {
  struct request r;
  r.raw = getenv("T_INDEX");
  if (!r.raw)
    return 0;
  r.len = atoi(r.raw);
  return table[r.len];
}

// Sources, propagations, filters and sinks of rules.yaml.
char *read_request(void);
char *decode(const char *);
void sanitize(char *);
int run_query(const char *);

void t_rules(void) {
  char *req = read_request();
  char *q = decode(req);
  run_query(q);
}

void t_filter(void) {
  char *req = read_request();
  sanitize(req);
  run_query(req);
}

// A sanitizer (a Filters rule) on a helper the analyzer inlines. The checker
// applies a filter as the call starts: on the argument it cleans what the body
// computes from it, on the return value (Args: [-1]) it does nothing.
int parse_index(const char *s) {
  return s ? atoi(s) : 0;
}

int t_sanitized(void) {
  const char *s = getenv("T_INDEX");
  return table[parse_index(s)];
}
