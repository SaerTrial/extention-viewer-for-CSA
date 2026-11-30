// C++: qualified names and overloads in the call graph. Double-click
// geo::area in the Call graph tab; it asks which overload to open.
namespace geo {
int area(int w, int h) { return w * h; }
int area(int side) { return area(side, side); }

struct Rect {
  int w = 0, h = 0;
  int size() const { return area(w, h); }
  int ratio() const { return w / h; } // h may be 0
};
} // namespace geo

int shapes_main() {
  geo::Rect r;
  return r.size() + geo::area(4) + r.ratio();
}
