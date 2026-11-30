namespace geo {
int area(int w, int h) { return w * h; }
int area(int side) { return area(side, side); }
struct Rect {
  int w, h;
  int size() const { return area(w, h); }
};
} // namespace geo

int main() {
  geo::Rect r{2, 3};
  return r.size() + geo::area(4);
}
