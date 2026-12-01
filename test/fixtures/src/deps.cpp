// Data dependencies in C++: references stand for what they are bound to, a
// non-const method may write its object, a lambda may write what it captures
// by reference, and a range-for's variable gets its value from the iterator.
struct Item {
  int count;
  int weight;
};
struct Bag {
  Item items[4];
  int used = 0;
  void add(int n);
  int total() const;
  Item &at(int i) { return items[i]; }
};

int refs(int n, int &out) {
  int total = 0;
  int &t = total;
  t += n;
  Item it{1, 2};
  Item &e = it;
  e.count = n;
  out = total + it.count;
  return it.weight;
}

int ranges(int n) {
  int arr[3] = {1, 2, n};
  int sum = 0;
  for (int x : arr)
    sum += x;
  for (int &y : arr)
    y = sum;
  return arr[0];
}

int objects(int n) {
  Bag b;
  b.add(n);
  int seen = b.total();
  int calls = 0;
  auto bump = [&calls](int by) { calls += by; };
  bump(seen);
  auto peek = [=]() { return seen; };
  return peek() + calls + b.total();
}
