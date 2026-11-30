#include <stdio.h>
#include "demo.h"

int main(int argc, char **argv) {
  (void)argv;
  int data[4] = {1, -2, 3, -4};
  printf("%d %d %d %d\n", fill_buffer(8, argc > 3), scaled(argc), checksum(data, 4), read_index());
  return 0;
}
