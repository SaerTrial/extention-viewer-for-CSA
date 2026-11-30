// String literals with escapes. Clang doubles every backslash and quote when it
// writes them into exploded graph labels; the labels must decode back to JSON.
void emit(const char *fmt, const char *arg);

int show(int n) {
  emit("%d \"%s\"\n\t{|}<>", "C:\\lib\\%s");
  return n + 1;
}
