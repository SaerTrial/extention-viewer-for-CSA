// Liveness in C++: an implicit destructor keeps its object live to the end of
// the scope, assigning through a reference kills nothing, operator= is a call.
struct Guard {
  Guard(int);
  Guard();
  ~Guard();
  Guard &operator=(const Guard &);
};
int use(const Guard &);

int scoped(int n, int &out) {
  Guard a(n);
  Guard b;
  b = a;
  int &r = out;
  r = 5;
  r += n;
  int sum = 0;
  int arr[3] = {1, 2, 3};
  for (int x : arr)
    sum += x;
  return use(b) + sum;
}
