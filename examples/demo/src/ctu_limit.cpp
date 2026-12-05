// The CTU import limit. To watch: Options, Build CTU index, then the Exploded
// graph of ctu_limit and its Calls list.
//
// Each stage has a file of its own, src/ctu_limit/stage1.cpp .. stage9.cpp. For
// one C++ file CTU loads at most ctu-import-cpp-threshold = 8 other translation
// units (C: ctu-import-threshold = 24), in the order the analyzer reaches the
// calls. clang prints nothing when it leaves a file out.

int stage1(int v);
int stage2(int v);
int stage3(int v);
int stage4(int v);
int stage5(int v);
int stage6(int v);
int stage7(int v);
int stage8(int v);
int stage9(int v);

// Default: stage1 .. stage8 are inlined from their files. stage9.cpp would be the
// ninth file, so stage9 is not inlined, the divisor is unknown and nothing is
// reported. ctu-import-cpp-threshold=9 or more: stage9 is inlined, it returns 0
// and core.DivideZero reports the division.
int ctu_limit(int x) {
  int v = stage1(x);
  v = stage2(v);
  v = stage3(v);
  v = stage4(v);
  v = stage5(v);
  v = stage6(v);
  v = stage7(v);
  v = stage8(v);
  int divisor = stage9(v);
  return 100 / divisor;
}
