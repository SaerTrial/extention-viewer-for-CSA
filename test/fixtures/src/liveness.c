// Live expressions: the operands of && and ?: stay live across CFG blocks.
int g(int);

int pick(int a, int b) {
  int r = (a && g(b)) ? g(a + b) : g(a - b);
  return r + (b ? a : 2);
}
