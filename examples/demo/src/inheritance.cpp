// Base and derived classes: virtual calls, constructors and destructors, casts.
// Put the cursor in a function and run "CSA Inspector: Inspect Function at
// Cursor".
//
// This file runs core, cplusplus, optin.cplusplus.VirtualCall,
// optin.cplusplus.UninitializedObject and
// alpha.cplusplus.DeleteWithNonVirtualDtor (Checkers tab).
#include <memory>

struct Base {
  virtual ~Base() = default;
  virtual int f() const { return 1; }
};

struct Derived : Base {
  int f() const override { return 0; }
};

// `new Derived` makes the dynamic type known: Derived::f is inlined and the
// division by zero is found. The Call graph has the declared callee, Base::f;
// the Exploded graph has the one that ran.
int devirt_new() {
  Base *b = new Derived;
  int r = 10 / b->f();
  delete b;
  return r;
}

// The dynamic type of b is not known. Calls: the path is split, Base::f is
// inlined on one side and the call is left open on the other. Missed: a
// Derived divides by zero here.
int devirt_unknown(const Base &b) { return 10 / b.f(); }

// The same function called with a Derived: found, on the path from this
// caller. The report is in devirt_unknown.
int devirt_known_by_caller() {
  Derived d;
  return devirt_unknown(d);
}

// The type comes out of a function of this file: found.
Base *make(int kind) {
  if (kind == 0)
    return new Derived;
  return new Base;
}
int devirt_factory() {
  Base *b = make(0);
  int r = 10 / b->f();
  delete b;
  return r;
}

// The same through std::make_unique and a std::unique_ptr<Base>.
int devirt_unique_ptr() {
  std::unique_ptr<Base> b = std::make_unique<Derived>();
  return 10 / b->f();
}

// A qualified call is not virtual: Base::f returns 1, and nothing is reported.
int base_call_explicit() {
  Derived d;
  return 10 / d.Base::f();
}

// A Derived copied into a Base is a Base: Base::f is called, 1 - 1 is found.
int sliced_copy() {
  Derived d;
  Base b = d;
  return 10 / (b.f() - 1);
}

// The cast fails and gives nullptr. On a local object the analyzer knows the
// type: "Called C++ object pointer is null" is found.
int dynamic_cast_local() {
  Base b;
  Derived *d = dynamic_cast<Derived *>(&b);
  return d->f();
}

// The same on a heap object. Missed: the cast is taken to succeed, and d->f()
// is inlined as Base::f.
int dynamic_cast_heap() {
  Base *b = new Base;
  Derived *d = dynamic_cast<Derived *>(b);
  int r = d->f();
  delete b;
  return r;
}

// A static_cast to a type the object does not have. Missed, also with
// alpha.core.DynamicTypeChecker.
int bad_downcast() {
  Base *b = new Base;
  Derived *d = static_cast<Derived *>(b);
  int r = d->f();
  delete b;
  return r;
}

// A derived method that calls its base's: two inlined calls deep,
// Savings::rate and Account::rate, to the division by zero.
struct Account {
  int balance;
  explicit Account(int b) : balance(b) {}
  virtual ~Account() = default;
  virtual int rate() const { return 1; }
};
struct Savings : Account {
  explicit Savings(int b) : Account(b) {}
  int rate() const override { return Account::rate() - 1; }
};
int inherited_call() {
  Savings s(10);
  return s.balance / s.rate();
}

// Constructors run base first, destructors derived first: open is 0 again
// after the block, and the division by zero is found. The exploded graph has
// Log::Log inside Session::Session, and ~Log inside ~Session.
struct Log {
  int &n;
  explicit Log(int &c) : n(c) { n += 1; }
  ~Log() { n -= 1; }
};
struct Session : Log {
  explicit Session(int &c) : Log(c) { n += 10; }
  ~Session() { n -= 10; }
};
int dtor_chain() {
  int open = 0;
  { Session s(open); }
  return 100 / open;
}

// A pointer to the second base: found. The store names the field
// through the base: Base{it,Priced}.price.
struct Named {
  int id = 1;
};
struct Priced {
  int price = 0;
};
struct Item : Named, Priced {};
int second_base() {
  Item it;
  Priced *p = &it;
  return 100 / p->price;
}

// Found by optin.cplusplus.VirtualCall: in Widget's constructor, init() is
// Widget::init, not Fancy::init.
struct Widget {
  Widget() { init(); }
  virtual ~Widget() = default;
  virtual void init() {}
};
struct Fancy : Widget {
  void init() override {}
};
void virtual_in_ctor() { Fancy f; }

// Found by cplusplus.PureVirtualCall: a pure virtual call in a constructor.
struct Abstract {
  Abstract() { setup(); }
  virtual ~Abstract() = default;
  virtual void setup() = 0;
};
struct Concrete : Abstract {
  void setup() override {}
};
void pure_virtual_in_ctor() { Concrete c; }

// Found by alpha.cplusplus.DeleteWithNonVirtualDtor: deleted through a base
// whose destructor is not virtual.
struct Polygon {
  virtual int sides() const { return 0; }
  ~Polygon() {}
};
struct Square : Polygon {
  int sides() const override { return 4; }
};
void delete_without_virtual_dtor() {
  Polygon *s = new Square;
  delete s;
}

// An array of Derived deleted as an array of Base. clang 19: found by
// cplusplus.ArrayDelete. clang 18: tick alpha.cplusplus.ArrayDelete.
void array_delete_as_base() {
  Base *arr = new Derived[3];
  delete[] arr;
}

// Found by optin.cplusplus.UninitializedObject: the constructor leaves y unset.
struct Point {
  int x, y;
  Point(int a) : x(a) {}
};
int uninit_field() {
  Point p(1);
  return p.x;
}
