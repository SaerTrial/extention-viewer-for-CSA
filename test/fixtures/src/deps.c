// Data dependencies: which statements a value comes from.
struct pt {
  int x, y;
};
int parse(const char *s, int *out);

// Whole writes, a loop, one array element, one field, a pointer to a local,
// a value from two blocks (?:), and a variable some path never writes.
int slice_me(const int *data, int n, int flag) {
  int sum = 0;
  int unused = 7;
  int last;
  int buf[4];
  struct pt p;
  p.x = n;
  for (int i = 0; i < n; ++i) {
    if (data[i] > 0)
      sum += data[i] * 2;
    else
      sum -= data[i];
    buf[i & 3] = sum;
  }
  int *q = &unused;
  *q = flag;
  int pick = flag && n > 2 ? buf[0] : p.x;
  if (flag)
    last = pick;
  return sum + last + unused;
}

// Pointers that walk: `*d++ = *s++` writes d and what d pointed to.
int copy(char *dst, const char *src, int n) {
  char *d = dst;
  const char *s = src;
  int moved = 0;
  while (n-- > 0) {
    *d++ = *s++;
    moved++;
  }
  *d = 0;
  return moved + (int)(d - dst);
}

// A call that gets `&v` may fill it; fields are told apart by name.
int outparam(const char *text) {
  int v;
  int w;
  struct pt p;
  if (!parse(text, &v))
    return -1;
  p.x = v;
  return v + p.x + p.y + w;
}
