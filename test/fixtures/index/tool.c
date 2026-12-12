// Another program: its own dup(), and a call to a function that is only static elsewhere.
int dup(int v) { return -v; }
int hidden(int x);

int main(void) { return dup(1) + hidden(2); }
