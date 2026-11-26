# C Interface for Q - Part 3

![Cover Image](./images/c_interface.webp "Cover Image")

In [Part 1](https://jkane17.github.io/blog/q/c_interface_part_1.html), we met the Q object (`QObj`) and learned to create and read atoms and simple lists from C. In [Part 2](https://jkane17.github.io/blog/q/c_interface_part_2.html), we built composite values on top of them, such as mixed lists, dictionaries, and tables, and saw who owns what once objects are placed inside one another.

Two things have been missing so far. First, every object has been built in one go: we always knew exactly what it would hold when we created it. Second, every example has been a standalone C program with its own `main`, creating Q objects only for itself. We have not yet called any of our C code from Q, which is one of the main reasons for writing C for Q at all.

This part fills both gaps:

- **[Adding Elements to Lists](#adding-elements-to-lists).** We look at the functions that append to an existing list, one item or a whole list at a time. Along the way, we see why they take the _address_ of a list pointer, why a list must not be shared while it is appended to, and how kdb+'s memory allocator keeps it cheap to grow a list one item at a time.
- **[Building a Shared Library](#building-a-shared-library).** We put everything from the three parts together into a C function, `wordCount`, compile it into a shared library, load it into a running Q session with `2:`, and call it like any other Q function. We also see how to signal errors back to Q and how to check that our function does not leak memory. Finally, in [Why Write It in C?](#why-write-it-in-c), we measure C functions against equivalent Q code, to see when writing C really is faster, and when it is not.

The standalone examples are built in the same way as in Part 1 (see [Building the Examples](https://jkane17.github.io/blog/q/c_interface_part_1.html#building-the-examples)). The shared library is built a little differently, as described in [Compiling](#compiling).

## Recap

In [Part 1](https://jkane17.github.io/blog/q/c_interface_part_1.html) and [Part 2](https://jkane17.github.io/blog/q/c_interface_part_2.html), we saw that:

- Every Q value is a `QObj`: a 16-byte object made up of an 8-byte header holding the value's `type`, `attr`, and reference count (`refs`), and an 8-byte union holding either an atom's value or a list's `length`. A list's items follow straight after, so its first item starts 16 bytes in. A negative `type` is an atom, a positive one is a list, and `0` is a mixed list.
- Objects are created with the `qNew` functions, such as `qNewLongList` and `qNewMixedList`, read with the `qGet` functions, such as `qGetLongAtIndex` and `qGetMixedAtIndex`, and released with `qDecRef`.
- A char list is not null-terminated, and a symbol is a pointer to an interned string, created with `qInternString` or `qInternFixedString`.
- Functions that build one object from others, such as `qNewMixedList` and `qNewDict`, take ownership of their arguments, so only the outermost object is released. Accessors that return a `QObj *` return borrowed pointers, which must not be released. To keep using an object independently, call `qIncRef` on it.
- A `NULL` return means an error. `qCheckError` turns it into an error object whose message `qGetError` reads.
- The type check functions, such as `qIsCharList` and `qIsMixedList`, tell us what an object holds before we read it.

## Adding Elements to Lists

So far, we have passed an array to `qNewLongList`, a fixed set of arguments to `qNewMixedList`, or allocated a list of the right length with `qNewList` and filled in every slot. Real code is rarely that tidy. We might be reading rows from a file, parsing messages off a socket, or filtering one list into another, and not know how many items we will end up with until we are done.

In Q, we would simply join onto the list as we go:

```q
q)list:1 12 123
q)list,:1234
q)list
1 12 123 1234
```

kdb+'s C API offers the same thing through four functions, `ja`, `jk`, `js`, and `jv`. qlib wraps each of them, and adds one more for symbols:

| Function             | Appends                               | To                      | Wraps |
| -------------------- | ------------------------------------- | ----------------------- | ----- |
| `qAppendValue`       | A single raw value                    | A simple list           | `ja`  |
| `qAppendObject`      | A Q object                            | A mixed list            | `jk`  |
| `qAppendSymbol`      | A null-terminated string              | A symbol list           | `js`  |
| `qAppendFixedSymbol` | The first `length` characters of text | A symbol list           | `js`  |
| `qAppendList`        | Every item of another list            | A list of the same type | `jv`  |

### The Rules of Appending

Before looking at each function, there are three rules that apply to all of them.

1. **They take the address of the list pointer.** Every append function takes a `QObj **` rather than a `QObj *`. A list's items are stored inline, straight after its header (see [Definition in Part 1](https://jkane17.github.io/blog/q/c_interface_part_1.html#definition)), so when a list runs out of room it cannot grow in place: kdb+ allocates a bigger block, copies the list into it, and frees the old one. As we will see [below](#how-often-does-a-list-move), this does not happen on every append, but we cannot easily tell which append it will be, so we must assume the list may move on any of them. By passing `&list`, we let the function write the new address back into our variable, so `list` always points at the current list. The functions also return the new pointer, but there is no need to use it: `qAppendValue(&list, &value);` is enough.

    The flip side is that any _other_ copy of the old pointer can be left dangling after the call:

    ```c
    QObj *list = qNewLongList(longs, 3);
    QObj *alias = list;
    qAppendValue(&list, &value); // list is updated, alias may now point at freed memory
    ```

2. **The list must not be shared.** Appending modifies the list in place, so it must have a single owner, meaning its reference count is `0` (see [Ownership in Part 2](https://jkane17.github.io/blog/q/c_interface_part_2.html#ownership)). If something else also holds a reference to the list, such as a dictionary it has been placed in, then appending to it changes the list behind that owner's back, or frees memory it is still using when the list is reallocated. If you need to append to a list you do not own outright, make a copy first. One way is to create an empty list of the same type and append the shared list's items to it with [`qAppendList`](#append-a-list), which leaves the original untouched.

3. **The list must be the right type.** Each function only accepts the kinds of list given in the table above. Appending a raw value to a mixed list, or an object to a long list, makes no sense, and the functions check for it.

As with the other functions in this series, these checks (along with checks for `NULL` arguments) are made with `assert`, so they only run in debug builds. In a build with `NDEBUG` defined, breaking a rule is undefined behaviour.

### Append a Raw Value

```c
QObj *qAppendValue(QObj **list, void *value);
```

`qAppendValue` appends a single value to a simple list, such as a long or a boolean list. `list` is the address of our list pointer, and `value` is a pointer to the value to append.

Let us start with the Q example from above, appending `1234` to a list of longs:

```c
#include <inttypes.h>
#include <stdio.h>
#include "q.h"

int main(void) {
    QLong longs[] = {1, 12, 123};
    QObj *list = qNewLongList(longs, 3);

    QLong newValue = 1234;
    qAppendValue(&list, &newValue);

    for (QSize i = 0; i < list->length; i++)
        printf("list[%" PRIu64 "] = %" PRId64 "\n", i, qGetLongAtIndex(list, i));

    qDecRef(list);
    return 0;
}
```

Output:

```
list[0] = 1
list[1] = 12
list[2] = 123
list[3] = 1234
```

Note that `value` is a pointer, not the value itself. A simple list can hold any of the primitive types, from a 1-byte boolean to a 16-byte GUID, so a single function can only accept them all by taking a pointer to the value. We cannot write `qAppendValue(&list, 1234)` (or `&1234`). Instead, we either store the value in a variable first, as above, or use a C compound literal, which creates an unnamed variable of a given type in place:

```c
qAppendValue(&list, &(QLong){1234});
```

The compound literal has the added benefit of stating the value's type, `QLong`, right where it is appended, which matters for the reason we will see [shortly](#the-value-must-match-the-lists-type).

#### Growing a List from Empty

The real strength of appending is that we no longer need to know the final length of a list when we create it. We can start with an empty list, created by passing a length of `0`, and grow it one item at a time:

```c
#include <inttypes.h>
#include <stdio.h>
#include "q.h"

int main(void) {
    QObj *squares = qNewLongList(NULL, 0);

    for (QLong i = 1; i <= 5; i++) {
        QLong square = i * i;
        qAppendValue(&squares, &square);
    }

    printf("Length = %" PRIu64 "\n", squares->length);
    for (QSize i = 0; i < squares->length; i++)
        printf("squares[%" PRIu64 "] = %" PRId64 "\n", i, qGetLongAtIndex(squares, i));

    qDecRef(squares);
    return 0;
}
```

Output:

```
Length = 5
squares[0] = 1
squares[1] = 4
squares[2] = 9
squares[3] = 16
squares[4] = 25
```

The list's `length` is updated with each append, so we can loop over it afterwards exactly as we would any other list.

#### How Often Does a List Move?

Growing a list one item at a time might sound expensive: if every append allocated a new block and copied the whole list across, building a list of `n` items would copy roughly `n²/2` items in total. Fortunately, that is not how it works.

kdb+ manages its own memory using a [buddy allocator](https://en.wikipedia.org/wiki/Buddy_memory_allocation), which hands out blocks whose sizes are powers of two (for a closer look at how this works in Q, see [Analysis of Q Memory Allocation](https://jkane17.github.io/blog/q/analysis_of_q_memory_allocation.html)). A list is given the smallest block that fits its 16 bytes of header and length plus its items, so there is usually spare room at the end of the block. An append that fits in that spare room just writes the new item and updates `length`. The list only moves when it outgrows its block, and then it moves into a block twice the size.

We can see this by appending to a long list one item at a time and printing a line whenever the list's address changes:

```c
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include "q.h"

int main(void) {
    QObj *list = qNewLongList(NULL, 0);
    uintptr_t previous = (uintptr_t)list;

    for (QLong i = 0; i < 300; i++) {
        qAppendValue(&list, &i);
        if ((uintptr_t)list != previous) {
            printf("moved at length %3" PRIu64 " (%4" PRIu64 " bytes)\n",
                   list->length, (uint64_t)(16 + list->length * sizeof(QLong)));
            previous = (uintptr_t)list;
        }
    }

    qDecRef(list);
    return 0;
}
```

Output:

```
moved at length   1 (  24 bytes)
moved at length   3 (  40 bytes)
moved at length   7 (  72 bytes)
moved at length  15 ( 136 bytes)
moved at length  31 ( 264 bytes)
moved at length  63 ( 520 bytes)
moved at length 127 (1032 bytes)
moved at length 255 (2056 bytes)
```

300 appends, but only 8 moves, each one coming just as the list grew past 16, 32, 64, ... 2048 bytes. Because the block doubles each time, the total amount of copying stays proportional to the final length of the list, so appending one item at a time is cheap on average. We get the same pattern whether the program is linked against KX's `c.o`, as here, or runs inside a Q process as a shared library.

> Note: We keep the old address as a `uintptr_t` (an integer) rather than a `QObj *`. Once the list has moved, the old pointer refers to freed memory, and C does not allow such a pointer to be used at all, not even to compare it.

If you know how many items a list will end up with, creating it at that size with `qNewList` and filling it in still avoids the moves altogether. But when you don't, appending is a perfectly reasonable way to build a list.

#### The Value Must Match the List's Type

Taking a `void *` has a cost: the compiler can no longer check the type of the value for us. `qAppendValue` copies exactly as many bytes as one element of the list occupies (1 for a boolean, 8 for a long, and so on) from wherever `value` points, and it has no way of knowing what is really there.

Here, we append an `int` of `-1` to a boolean list:

```c
#include <inttypes.h>
#include <stdio.h>
#include "q.h"

int main(void) {
    QBoolean booleans[] = {1, 0, 1};
    QObj *list = qNewBooleanList(booleans, 3);

    int newValue = -1; // an int, not a QBoolean
    qAppendValue(&list, &newValue);

    for (QSize i = 0; i < list->length; i++)
        printf("list[%" PRIu64 "] = %hhu\n", i, qGetBooleanAtIndex(list, i));

    qDecRef(list);
    return 0;
}
```

Output:

```
list[0] = 1
list[1] = 0
list[2] = 1
list[3] = 255
```

It compiles without a warning and runs, but the list now contains a boolean that is neither true nor false. `qAppendValue` copied the first byte of the `int`, and since `-1` has every bit set, that byte is `0xFF`, or `255`. The rest of the `int` was ignored.

This time we got off lightly. The opposite mistake, passing a pointer to a value that is _smaller_ than the list's element type, such as an `int` for a long list, makes `qAppendValue` read past the end of the variable, which is undefined behaviour. The rule is simple: always pass a pointer to a variable of exactly the list's element type, such as a `QBoolean` for a boolean list or a `QLong` for a long list.

> Note: The value may be an element of the list itself, for example `qAppendValue(&list, (QLong *)list->list)` to append a copy of the first item. Since the list can be freed while it is reallocated, `qAppendValue` copies the value before appending it.

Symbol lists are the one simple list where `qAppendValue` is best avoided. A symbol list holds pointers to _interned_ strings (see [Characters and Symbols in Part 1](https://jkane17.github.io/blog/q/c_interface_part_1.html#characters-and-symbols)), but `qAppendValue` copies whatever pointer it is given, so it is easy to append a pointer to an ordinary C string by mistake. We will see the recommended way to do it [below](#append-a-symbol).

### Append a `QObj`

```c
QObj *qAppendObject(QObj **list, QObj *obj);
```

Mixed lists hold pointers to other Q objects rather than raw values, so they have their own append function. `qAppendObject` appends `obj` to the end of the mixed list that `list` points to.

Let us take the mixed list we built in [Part 2](https://jkane17.github.io/blog/q/c_interface_part_2.html#example) and add a float to the end of it:

```c
#include <inttypes.h>
#include <stdio.h>
#include "q.h"

int main(void) {
    QObj *symbol = qNewSymbol("abc");
    QObj *long_ = qNewLong(10);
    QObj *chars = qNewCharListFromString("xyz");
    QObj *mixedList = qNewMixedList(3, symbol, long_, chars);

    // The list takes ownership of the new float atom
    qAppendObject(&mixedList, qNewFloat(3.14));

    printf("Length = %" PRIu64 "\n\n", mixedList->length);
    printf("mixedList[0] = %s\n", qGetSymbol(qGetMixedAtIndex(mixedList, 0)));
    printf("mixedList[1] = %" PRId64 "\n", qGetLong(qGetMixedAtIndex(mixedList, 1)));

    QObj *charList = qGetMixedAtIndex(mixedList, 2); // borrowed: do not release
    printf("mixedList[2] = %.*s\n", (int)charList->length, (char *)charList->list);

    printf("mixedList[3] = %.2f\n", qGetFloat(qGetMixedAtIndex(mixedList, 3)));

    // Releases the list and all four items
    qDecRef(mixedList);
    return 0;
}
```

Output:

```
Length = 4

mixedList[0] = abc
mixedList[1] = 10
mixedList[2] = xyz
mixedList[3] = 3.14
```

#### Ownership

`qAppendObject` follows the same ownership rule as `qNewMixedList`: the list **takes ownership** of `obj`. That is why we could pass `qNewFloat(3.14)` straight in without keeping a pointer to it. The float is released along with the rest of the list by the final `qDecRef(mixedList)`, and we must not release it ourselves.

If we do want to keep using an object after the list has been released, we call `qIncRef` on it before appending it, and `qDecRef` when we are done with it, just as we did for `qNewMixedList`.

One object can never be appended: the list itself. Releasing a list releases each of its items, so releasing a list that contains itself would release the list again while it is already being freed. `qAppendObject` therefore checks that `obj` is not `*list`.

#### Lists of Lists, Revisited

In [Part 2](https://jkane17.github.io/blog/q/c_interface_part_2.html#lists-of-lists), we built a list of strings by allocating a mixed list with `qNewList` and filling in its slots by hand, which meant knowing the number of strings in advance and remembering to set every slot. With `qAppendObject`, we can start with an empty mixed list instead and append each string as we create it:

```c
#include <inttypes.h>
#include <stdio.h>
#include "q.h"

int main(void) {
    const QChar *words[] = {"alpha", "beta", "gamma"};
    QSize count = sizeof(words) / sizeof(words[0]);

    QObj *strings = qNewList(Q_TYPE_MIXED, 0);
    for (QSize i = 0; i < count; i++)
        qAppendObject(&strings, qNewCharListFromString(words[i]));

    for (QSize i = 0; i < strings->length; i++) {
        QObj *item = qGetMixedAtIndex(strings, i);
        printf("strings[%" PRIu64 "] = %.*s\n", i, (int)item->length, (char *)item->list);
    }

    qDecRef(strings);
    return 0;
}
```

Output:

```
strings[0] = alpha
strings[1] = beta
strings[2] = gamma
```

Every slot up to `length` is always set, because `length` only grows when an item is appended. There is no window in which the list contains a slot we have forgotten to fill in.

### Append a Symbol

```c
QObj *qAppendSymbol(QObj **list, const QChar *string);
QObj *qAppendFixedSymbol(QObj **list, const QChar *string, QSize length);
```

As we saw in [Characters and Symbols in Part 1](https://jkane17.github.io/blog/q/c_interface_part_1.html#characters-and-symbols), a symbol is a pointer to an interned string: a single, shared copy of the string stored in kdb+'s symbol table. Two symbols with the same text are the same pointer, which is what makes comparing symbols so fast.

kdb+'s `js`, which appends to a symbol list, does not intern the string it is given. It simply stores the pointer. Passing it an ordinary C string, such as a local buffer, leaves the list holding a pointer that is not a real symbol. It will not compare equal to the same symbol created elsewhere, and once the buffer goes out of scope it points at nothing at all.

qlib's `qAppendSymbol` avoids this by interning the string before appending it, in the same way as `qNewSymbol` and `qNewSymbolList`. So we can pass it any null-terminated string:

```c
#include <inttypes.h>
#include <stdio.h>
#include "q.h"

int main(void) {
    QSymbol symbols[] = {"abc", "def", "ghi"};
    QObj *list = qNewSymbolList(symbols, 3);

    QChar buffer[] = "jkl"; // a plain C string, not interned
    qAppendSymbol(&list, buffer);

    for (QSize i = 0; i < list->length; i++)
        printf("list[%" PRIu64 "] = %s\n", i, qGetSymbolAtIndex(list, i));

    printf("interned: %d\n", qGetSymbolAtIndex(list, 3) == qInternString("jkl"));
    printf("not buffer: %d\n", qGetSymbolAtIndex(list, 3) != buffer);

    qDecRef(list);
    return 0;
}
```

Output:

```
list[0] = abc
list[1] = def
list[2] = ghi
list[3] = jkl
interned: 1
not buffer: 1
```

The last two lines confirm what happened: the new item is the very same pointer that interning `"jkl"` returns, and it is not a pointer to our `buffer`, so the list does not depend on `buffer` staying alive.

Interning a string that has already been interned returns the same symbol, so passing a `QSymbol` to `qAppendSymbol` is also fine. It just costs a lookup in the symbol table.

#### Appending Part of a String

`qAppendSymbol` needs a null-terminated string, but text often arrives as part of a larger buffer, such as a field in a line of CSV. `qAppendFixedSymbol` takes a `length` as well, and interns at most that many characters (stopping early if it meets a null character), so we can append a slice of a buffer without first copying it into a string of its own.

Here, we use it to split a comma-separated string into a symbol list:

```c
#include <inttypes.h>
#include <stdio.h>
#include "q.h"

int main(void) {
    // Split a comma-separated string into a symbol list
    const QChar *text = "abc,de,,fghi";
    QObj *list = qNewSymbolList(NULL, 0);

    const QChar *start = text;
    for (const QChar *p = text;; p++) {
        if (*p == ',' || *p == '\0') {
            qAppendFixedSymbol(&list, start, (QSize)(p - start));
            if (*p == '\0')
                break;
            start = p + 1;
        }
    }

    for (QSize i = 0; i < list->length; i++)
        printf("list[%" PRIu64 "] = `%s\n", i, qGetSymbolAtIndex(list, i));

    qDecRef(list);
    return 0;
}
```

Output:

```
list[0] = `abc
list[1] = `de
list[2] = `
list[3] = `fghi
```

`start` marks the beginning of the current field and `p` scans ahead for the next comma, so `p - start` is the field's length. The empty field between `de` and `fghi` has a length of `0`, which appends the null symbol `` ` ``.

### Append a List

```c
QObj *qAppendList(QObj **left, QObj *right);
```

Finally, `qAppendList` appends every item of `right` to the end of `left`, the C equivalent of Q's `left,:right`. Unlike Q's `,`, which will happily join lists of different types into a mixed list, both must be lists of the same type: two long lists, two symbol lists, or two mixed lists, for example.

```c
#include <inttypes.h>
#include <stdio.h>
#include "q.h"

int main(void) {
    QLong leftLongs[] = {1, 12, 123};
    QObj *list = qNewLongList(leftLongs, 3);

    QLong rightLongs[] = {4, 45, 456};
    QObj *right = qNewLongList(rightLongs, 3);

    qAppendList(&list, right);
    qDecRef(right); // still owned by us, so we release it

    for (QSize i = 0; i < list->length; i++)
        printf("list[%" PRIu64 "] = %" PRId64 "\n", i, qGetLongAtIndex(list, i));

    qDecRef(list);
    return 0;
}
```

Output:

```
list[0] = 1
list[1] = 12
list[2] = 123
list[3] = 4
list[4] = 45
list[5] = 456
```

Unlike `qAppendObject`, `qAppendList` does **not** take ownership of `right`. It is only **borrowed**: its items are copied into `left`, and `right` itself is not changed (though for mixed lists, its items are now shared, as we will see next). We still own it, so we release it ourselves once we have finished with it.

#### Joining Mixed Lists

When the two lists are mixed lists, the items are Q objects, and "copying" an item means copying its pointer. `left` and `right` then share those objects, so `qAppendList` increments each item's reference count to record that it now has an extra owner:

```c
#include <inttypes.h>
#include <stdio.h>
#include "q.h"

int main(void) {
    QObj *left = qNewMixedList(2, qNewLong(1), qNewSymbol("a"));
    QObj *right = qNewMixedList(2, qNewCharListFromString("xyz"), qNewFloat(2.5));

    qAppendList(&left, right);

    QObj *shared = qGetMixedAtIndex(right, 0);
    printf("refs after join = %d\n", shared->refs);

    qDecRef(right);
    printf("refs after release = %d\n", shared->refs);

    QObj *chars = qGetMixedAtIndex(left, 2);
    printf("left[2] = %.*s\n", (int)chars->length, (char *)chars->list);
    printf("left[3] = %.1f\n", qGetFloat(qGetMixedAtIndex(left, 3)));

    qDecRef(left);
    return 0;
}
```

Output:

```
refs after join = 1
refs after release = 0
left[2] = xyz
left[3] = 2.5
```

After the join, the char list `"xyz"` is owned by both lists, so its reference count goes from `0` to `1`. Releasing `right` drops it back to `0` rather than freeing it, and `left` can carry on using it. Each list can be released independently, in either order.

> Note: Because the items are now shared, they should be treated as read-only. Modifying `"xyz"` through `left` would also change it in `right`, and appending to it would break the "must not be shared" rule from earlier.

As with `qAppendObject`, a list cannot be appended to itself: `right` must not be `*left`.

## Building a Shared Library

Every example so far has been a standalone C program: it has a `main` function, it is linked against KX's C API library (`c.o`), and it creates Q objects for its own use. That is how you would write a C client that talks to a Q process, but it is only half of what the C API is for.

The other half goes the opposite way. We compile C functions into a shared library, load it into a running Q process with [`2:`](https://code.kx.com/q/ref/dynamic-load/), and call those functions from Q as if they were written in Q. This is how Q is given access to existing C libraries, or to a hot loop that has been rewritten in C for speed (we will see when that pays off in [Why Write It in C?](#why-write-it-in-c)).

The good news is that nothing we have learned changes. A function called from Q receives its arguments as `QObj`s and returns a `QObj`, so everything from Parts 1 and 2 and from this part applies.

### Anatomy of a Function Called from Q

A function that can be called from Q has the following shape:

```c
QObj *name(QObj *x, QObj *y, ...);
```

It takes between 1 and 8 `QObj *` arguments, one for each argument passed in Q, and returns a `QObj *`. There are four things to know about how such a function talks to Q.

1. **The arguments are borrowed.** The objects we are given belong to the caller in Q. We can read them as much as we like, but we must not release them, and we must not modify them, since they may be shared with variables in the Q session. In particular, the append functions from this part must not be used on an argument, as an argument does not meet the "must not be shared" rule.

2. **The result is handed to Q.** Q takes ownership of the object we return, and releases it when it is no longer needed. So we return a newly created object, and do not release it ourselves. (To return one of our arguments unchanged, call `qIncRef` on it first, since it is only borrowed.)

3. **Errors are signalled by returning `NULL`.** In [Part 2](https://jkane17.github.io/blog/q/c_interface_part_2.html#errors), we saw that qlib's functions report a failure by returning `NULL` and setting an error message, which we then read with `qCheckError`. Our own functions report errors in the same way, using `qNewError`:

    ```c
    QObj *qNewError(const QChar *error);
    ```

    `qNewError` sets the error message and returns `NULL`, so it is used as a return value: `return qNewError("type");`. When a function called from Q returns `NULL`, Q signals the error, just like `'type` in Q. Before returning an error, release any objects we have created, as nothing else will.

4. **Asserts stop the whole process.** qlib checks its arguments with `assert` in debug builds. In a standalone program, a failed assert ends that program. In a shared library, it ends the Q process the library is loaded into, along with all of its data. A function called from Q should therefore check its arguments itself, with the type check functions from [Part 2](https://jkane17.github.io/blog/q/c_interface_part_2.html#type-check-functions), and return an error rather than pass something invalid on to qlib.

### Example: Counting Words

Let us put this together. We will write a function, `wordCount`, that takes a string and returns a dictionary mapping each word in it to the number of times it appears. In Q, for a string with single spaces between its words, that would be:

```q
q)count each group `$" " vs "the cat sat on the mat"
the| 2
cat| 1
sat| 1
on | 1
mat| 1
```

In C, we build up two lists, `words` and `counts`, as we scan the string, appending each new word as we find it. This is exactly the problem appending solves: we have no idea how many distinct words there are until we reach the end of the string. (Unlike `" " vs`, which gives an empty word for each extra space, our version treats any run of whitespace as a single separator.)

```c
#include <stdbool.h>
#include "q.h"

static bool isSpace(QChar c) {
    return c == ' ' || c == '\t' || c == '\n' || c == '\r';
}

// Count how many times each word appears in a string.
// Called from Q as: wordCount "the cat sat on the mat"
QObj *wordCount(QObj *text) {
    if (!qIsCharList(text))
        return qNewError("type");

    QObj *words = qNewSymbolList(NULL, 0);
    QObj *counts = qNewLongList(NULL, 0);

    const QChar *chars = (const QChar *)text->list;
    QSize i = 0;
    while (i < text->length) {
        // Skip any whitespace before the next word
        while (i < text->length && isSpace(chars[i]))
            i++;
        if (i == text->length)
            break;

        // Find the end of the word
        QSize start = i;
        while (i < text->length && !isSpace(chars[i]))
            i++;

        // Interned symbols with the same text are the same pointer, so we can compare
        // pointers to find a word we have already seen
        QSymbol word = qInternFixedString(chars + start, i - start);
        QSize j = 0;
        while (j < words->length && qGetSymbolAtIndex(words, j) != word)
            j++;

        if (j < words->length) {
            ((QLong *)counts->list)[j]++;
        } else {
            qAppendSymbol(&words, word);
            QLong one = 1;
            qAppendValue(&counts, &one);
        }
    }

    // The dictionary takes ownership of words and counts
    return qNewDict(words, counts);
}
```

There is no `main`, because Q is the program: our function is only ever called by Q. Taking it step by step:

1. **Check the argument.** `text` is borrowed from Q, and it could be anything that Q passes. `qIsCharList` (see [Type Check Functions in Part 2](https://jkane17.github.io/blog/q/c_interface_part_2.html#lists)) makes sure it really is a string before we read it as one. If it is not, we signal a `type` error. We do this before creating any objects, so there is nothing to release on the error path.
2. **Start with empty lists.** `qNewSymbolList(NULL, 0)` and `qNewLongList(NULL, 0)` (see [Lists in Part 1](https://jkane17.github.io/blog/q/c_interface_part_1.html#lists)) give us two empty lists to grow. We created them, so they have a single owner and are safe to append to.
3. **Scan the string.** A char list is not null-terminated (see [`char` Lists in Part 1](https://jkane17.github.io/blog/q/c_interface_part_1.html#char-lists)), so we use its `length` to know where it ends, and find each word as a `start` position and a length.
4. **Intern the word.** `qInternFixedString` interns just the word's characters, straight from the middle of the string, as `qAppendFixedSymbol` did [earlier in this part](#appending-part-of-a-string). Because interned symbols with the same text are the same pointer, we can check whether we have seen a word before by comparing pointers with `!=`, without comparing any strings ourselves.
5. **Count it.** If the word is already in `words`, we increment its count in place. Otherwise, we append it to `words` with [`qAppendSymbol`](#append-a-symbol), and append a count of `1` to `counts` with [`qAppendValue`](#append-a-raw-value). The word is already interned, so `qAppendSymbol` simply finds the same symbol again.
6. **Return a dictionary.** `qNewDict` (see [Dictionaries in Part 2](https://jkane17.github.io/blog/q/c_interface_part_2.html#dictionaries)) takes ownership of both lists, and Q takes ownership of the dictionary. We release nothing, as everything we created is now owned by something else.

> Note: Searching `words` from the start for every word takes time proportional to the number of distinct words, which is fine for an example but slow for a large text. A real implementation would use a hash table. The point here is the shape of the function, not the algorithm.

### Compiling

Save the program above as `words.c`. A shared library is compiled with a few changes, and without KX's C API library. On Linux:

```bash
gcc -std=c2x -O2 -Wall -shared -fPIC -I $QLIB/include words.c $QLIB/libcdk.so -Wl,-rpath,$QLIB -o words.so
```

where `QLIB` is the path to the qlib install, as in [Building the Examples in Part 1](https://jkane17.github.io/blog/q/c_interface_part_1.html#building-the-examples). Compared with the command we used for the standalone examples:

- `-O2` turns on the compiler's optimisations, which matters for code we are writing for speed, and `-Wall` turns on its warnings. A warning such as "implicit declaration of function `qAppendValue`" means the compiler could not find the function's declaration, usually because a header is missing or out of date. The library still builds, but `2:` then refuses to load it, with an error such as `undefined symbol: qAppendValue`, so treat warnings here as errors.
- `-shared` builds a shared library (`words.so`) instead of an executable, and `-fPIC` generates code that can be loaded at any address, which a shared library needs.
- `c.o` is gone. It is KX's library for standalone programs. Inside a Q process, the kdb+ functions it provided, such as `ktn` and `krr`, are provided by the Q process itself, so `c.o` is not needed and should not be linked in.
- `-Wl,-rpath,$QLIB` records where `libcdk.so` lives, so that it can be found when Q loads `words.so`. Without it, loading fails unless `libcdk.so` is somewhere the system already looks, such as a directory in `LD_LIBRARY_PATH`.

> Note: On macOS, the linker rejects the kdb+ functions as undefined symbols, as it does not know that the Q process will provide them. Add `-undefined dynamic_lookup` to tell it to leave them to be resolved when the library is loaded.

Since this is the build that runs inside a Q process, consider also defining `NDEBUG` (`-DNDEBUG`) once the code is working, to remove qlib's asserts. This only removes the asserts in the qlib functions compiled into `words.so`, which are the inline functions from qlib's headers, such as the append functions. The functions in `libcdk.so` keep their asserts unless qlib itself is built in release mode (`./build.sh --release`). Either way, removing the asserts does not make invalid arguments safe, which is why `wordCount` checks its own.

### Loading into Q

`2:` takes the path to the library and a pair of the function's name and number of arguments, and returns a Q function that calls it:

```q
q)wordCount:`:./words 2:(`wordCount;1)
q)wordCount "the cat sat on the mat"
the| 2
cat| 1
sat| 1
on | 1
mat| 1
```

Q adds the `.so` extension for us. We get exactly the same dictionary as the Q version, and it is an ordinary Q dictionary, so we can use it like any other:

```q
q)wc:wordCount "the cat sat on the mat"
q)wc`the
2
q)wordCount each ("a b a";"x y")
`a`b!2 1
`x`y!1 1
q)count wordCount ""
0
```

An empty string gives an empty dictionary, since the loop finds no words and we return the two empty lists we started with.

When we pass something other than a string, our type check turns it into an ordinary Q error, which can be caught with [`@` (Trap)](https://code.kx.com/q/ref/apply/#trap) like any other:

```q
q)wordCount 42
'type
  [0]  wordCount 42
       ^
q)@[wordCount;`abc;{"error: ",x}]
"error: type"
```

Without that check, `wordCount 42` would treat the long atom as if it were a string. An atom stores its value where a list stores its `length`, so the value `42` would be read as a length of 42, and the function would read 42 bytes of whatever memory follows the atom as characters. No assert would catch this, even in a debug build, because `wordCount` reads `text->length` and `text->list` directly rather than through a qlib function. When we tried this, `wordCount 1000000` returned a dictionary of 2,632 "words", which were just whatever bytes happened to be in that memory, and `wordCount 100000000` crashed the Q session. A wrong answer with no error is arguably the worse of the two.

### Checking for Leaks

Because Q only sees the objects we return, a function that forgets to release something leaks memory quietly, a little on every call. A simple way to catch this is to call the function many times and check that the memory in use, given by [`.Q.w`](https://code.kx.com/q/ref/dotq/#w-memory-stats), does not keep growing. Here we measure it twice, after 100,000 calls and again after 200,000:

```q
q)s:"the cat sat on the mat the end"
q)used:.Q.w[]`used
q)do[100000; wordCount s]
q).Q.w[][`used]-used
112
q)do[100000; wordCount s]
q).Q.w[][`used]-used
112
```

The small difference is not from `wordCount`: it is memory the session itself has used since we took the first reading, such as the `used` variable, and the exact number varies from run to run. What matters is that it does not change between the two readings. Another 100,000 calls added nothing, so every object `wordCount` creates is being released.

To see what a leak looks like, suppose `wordCount` started by taking a copy of its argument, and we forgot to release it:

```c
QObj *copy = qNewCharListFromFixedString((const QChar *)text->list, text->length);
// ... never released with qDecRef(copy)
```

Running the same check on that version gives:

```q
q)s:"the cat sat on the mat the end"
q)used:.Q.w[]`used
q)do[100000; wordCount s]
q).Q.w[][`used]-used
6400112
q)do[100000; wordCount s]
q).Q.w[][`used]-used
12800112
```

Now memory grows by 6,400,000 bytes every 100,000 calls, exactly 64 bytes a call. That is the size of the block holding each lost copy: 16 bytes of header and length plus 30 characters needs 46 bytes, which is rounded up to the next power of two, as we saw in [How Often Does a List Move?](#how-often-does-a-list-move). Memory that keeps growing in step with the number of calls is the signature of a leak.

### Why Write It in C?

At the start of this section, we said that one reason to write a function in C is speed. But Q is fast, and its built-in operations are written in C already, so it is fair to ask whether our own C code really does any better. The honest answer is: sometimes, by a lot, and sometimes not at all. Let us measure three cases with [`\ts`](https://code.kx.com/q/basics/syscmds/#ts-time-and-space), which reports how long an expression takes in milliseconds and how much memory it uses in bytes.

The libraries below are compiled with the same command as in [Compiling](#compiling), including `-O2`, and the timings were taken on a single machine. Yours will differ, but the comparisons should hold.

#### A Loop Q Can Only Run One Item at a Time

Q is at its fastest when the work is done by its primitives. That includes vector operations such as `x+y`, but also iterators applied directly to a primitive. `sums`, for example, is defined as `+\`, a scan of `+`, and kdb+ runs it as a native loop over the list. As soon as an iterator is applied to anything else, such as a lambda, Q has to call that function once for every item instead, which is far slower:

```q
q)x:-50+10000000?100
q)\ts +\[x]
15 134217920
q)\ts {x+y}\[x]
828 428435952
```

Both compute the same running sum, but the lambda version is more than 50 times slower, and uses more than three times the memory. The same happens with a composition of primitives, such as `(0|+)`, which Q also evaluates item by item. So the case where Q is slow is not "using an iterator", but an iterator over a function that kdb+ has no native loop for.

A running sum that never goes below zero is a simple example of that case. Whenever the total would become negative, it is reset to `0`. No primitive does this, so in Q we write it as a scan of a lambda, `{0|x+y}\`, which is called once for every item:

```q
q){0|x+y}\[0;3 -5 2 4 -1]
3 0 2 6 5
```

In C, it is one loop:

```c
#include "q.h"

// Running sum of a long list that never goes below 0: whenever the total would
// become negative, it is reset to 0.
// Called from Q as: floorSums 3 -5 2 4 -1
QObj *floorSums(QObj *values) {
    if (!qIsLongList(values))
        return qNewError("type");

    QObj *result = qNewList(Q_TYPE_LONG, values->length);
    const QLong *in = (const QLong *)values->list;
    QLong *out = (QLong *)result->list;

    QLong total = 0;
    for (QSize i = 0; i < values->length; i++) {
        total += in[i];
        if (total < 0)
            total = 0;
        out[i] = total;
    }
    return result;
}
```

We allocate the result with `qNewList` (see [List Allocation in Part 1](https://jkane17.github.io/blog/q/c_interface_part_1.html#list-allocation)), since we know exactly how long it will be, and fill in every slot. Loading it and comparing the two on 10 million values:

```q
q)floorSums:`:./sums 2:(`floorSums;1)
q)floorSums 3 -5 2 4 -1
3 0 2 6 5
q)x:-50+10000000?100
q)(floorSums x)~{0|x+y}\[0;x]
1b
q)\ts {0|x+y}\[0;x]
1281 428436096
q)\ts floorSums x
13 134217856
```

The C version gives the same result about 100 times faster, using less than a third of the memory. Its 134,217,856 bytes are almost all the result itself: 10 million longs need 80,000,016 bytes including the list's header and length, which the buddy allocator rounds up to a block of 2<sup>27</sup> = 134,217,728 bytes, just as we saw in [How Often Does a List Move?](#how-often-does-a-list-move).

For comparison, `sums` (`+\`), which is the same loop without the reset, takes about the same time as our C:

```q
q)\ts sums x
17 134217840
```

So C is not doing anything magical. It simply runs our loop at the speed of one of kdb+'s native loops, instead of the speed of calling a Q function 10 million times. This is the clearest case for writing C: a loop that Q can only express by iterating a function of our own, one item at a time.

#### Doing Less Work

Q can also be slowed down by doing more work than the problem needs. Suppose we want the index of the _last_ occurrence of a value in a list. Q's [`?` (Find)](https://code.kx.com/q/ref/find/) returns the first occurrence, and stops searching as soon as it finds it, but there is no built-in that searches from the end. The usual Q idiom is:

```q
q)x:1 5 3 5 2
q)last where x=5
3
```

This works, but it does far more than necessary. `x=5` compares every item and builds a boolean list as long as `x`, `where` turns that into a list of every matching index, and `last` then throws all but one of them away. In C, we can start at the end and stop at the first match:

```c
#include "q.h"

// Index of the last occurrence of value in list, or 0N if it does not appear.
// Called from Q as: findLast[list;value]
QObj *findLast(QObj *list, QObj *value) {
    if (!qIsLongList(list) || !qIsLong(value))
        return qNewError("type");

    const QLong *items = (const QLong *)list->list;
    QLong target = qGetLong(value);

    for (QSize i = list->length; i > 0; i--) {
        if (items[i - 1] == target)
            return qNewLong((QLong)(i - 1));
    }
    return qNewLong(Q_LONG_NULL);
}
```

The function takes two arguments, so it is loaded with ``2:(`findLast;2)``. When the value is not found, it returns a long null, `0N`, just as `last where` does for an empty list. Searching 10 million items for a value near the end:

```q
q)findLast:`:./find 2:(`findLast;2)
q)findLast[1 5 3 5 2;5]
3
q)findLast[1 5 3 5 2;7]
0N
q)x:til 10000000
q)\ts last where x=9999990
9 16777600
q)\ts findLast[x;9999990]
0 928
```

`findLast` only looks at the last 10 items, so it finishes too quickly to measure, while `last where` looks at all 10 million. It also allocates almost nothing (928 bytes, the same whatever we search for), where `x=9999990` needs a boolean list of 10 million bytes, held in a 16,777,216-byte block.

The speed-up depends entirely on where the value is. When it is near the start, both versions have to look at almost the entire list, and they take about the same time:

```q
q)\ts last where x=5
4 16777600
q)\ts findLast[x;5]
4 928
```

The memory saving remains, however, as `findLast` never builds the intermediate lists.

> Note: Another way to search from the end in Q is to reverse the list and use `?`, which stops at the first match:
>
> ```q
> q)x:1 5 3 5 2
> q)(count[x]-1)-reverse[x]?5
> 3
> ```
>
> This looks as though it should do less work, but `reverse` makes a reversed copy of the whole list before `?` even starts. On the 10 million longs above, that copy alone takes about 9 ms and 134 MB, eight times the memory of `last where`. As a result, it is slower than `last where` whether the value is near the end (10 ms against about 9 ms) or near the start (14 ms against 4 ms). It also gives `-1` rather than `0N` when the value is not found, since `?` returns the count of the list when there is no match.

#### Not Automatically Faster

C can also be slower, and our own `wordCount` shows how. Let us compare it with the Q version on two texts of 1 million words each: one made from only 8 distinct words, and one made from 65,536:

```q
q)few:" " sv string 1000000?`the`cat`sat`on`mat`a`dog`ran
q)many:" " sv string 1000000?`4
q)\ts count each group `$" " vs few
69 48777856
q)\ts wordCount few
18 560
q)\ts count each group `$" " vs many
90 48777856
q)\ts wordCount many
7438 2621568
```

With few distinct words, `wordCount` is almost 4 times faster, and uses almost no memory, since it never splits the text into a million separate strings as `" " vs` does. With many distinct words, it is more than 80 times _slower_. As we noted when writing it, `wordCount` searches its list of words from the start for every word it reads, so the more distinct words there are, the longer each search takes. Q's `group` uses a much better algorithm, and that matters far more than the language it is written in.

So, writing a function in C is worthwhile when Q can only express the work by iterating a function of our own, one item at a time, or when Q would do far more work than the problem needs. It is not a reason in itself to expect a speed-up. Whatever the reason, measure both versions with `\ts`, on realistic data, before deciding.

## Conclusion

In this part, we have seen how to grow lists from C, how to call our C code from Q, and when doing so is worth it. The key points are:

- **Lists can be grown in place.** `qAppendValue`, `qAppendObject`, `qAppendSymbol`, `qAppendFixedSymbol`, and `qAppendList` append to the end of an existing list, so a list can be built up without knowing its final length in advance. Starting from an empty list and appending as we go is a perfectly good way to build one.
- **Appending can move the list.** The append functions take the address of the list pointer (`&list`) and update it when the list is reallocated. Any other copy of the old pointer may be left pointing at freed memory.
- **Only append to a list you own outright.** The list must not be shared (its `refs` must be `0`), and it must be the kind of list the function expects.
- **Moves are rare.** kdb+ allocates memory in power-of-two blocks, so a list only moves when it outgrows its block, and appending one item at a time is cheap on average.
- **Raw values are not type checked.** `qAppendValue` copies as many bytes as one element of the list occupies, so `value` must point to a value of exactly the list's element type.
- **Symbols must be interned.** kdb+'s `js` stores whatever pointer it is given, so qlib's `qAppendSymbol` and `qAppendFixedSymbol` intern the string first. Interned symbols with the same text are the same pointer, so they can be compared with `==`.
- **Ownership differs between the append functions.** `qAppendObject` takes ownership of the object it appends, while `qAppendList` only borrows the list whose items it appends. When both lists are mixed lists, their items end up shared.
- **A function called from Q takes and returns `QObj`s.** It is compiled with `-shared -fPIC`, without `c.o` (the Q process provides the kdb+ functions), and loaded with `2:`. Its arguments are borrowed, so they must not be released or modified, and Q takes ownership of its result.
- **Errors are returned, not asserted.** A function called from Q signals an error by returning `qNewError`. A failed assert ends the whole Q process, so the function should check its own arguments with the type check functions.
- **Check for leaks by measuring twice.** Call the function many times and compare ``.Q.w[]`used`` after two rounds of calls. If it keeps growing with the number of calls, something is not being released.
- **C pays off when Q can only run the work one item at a time, or would do too much of it.** In [Why Write It in C?](#why-write-it-in-c), a loop where each step depends on the last ran about 100 times faster in C, and searching from the end of a list avoided building intermediate lists. But C is not automatically faster: an algorithm that is worse than the one Q's built-ins use can make C much slower. Always measure with `\ts`.

So far, we have covered the core of working with Q values from C: how they are laid out, how to create, read, and grow them, who owns them, how errors are reported, how to package C code so that Q can call it, and how to tell whether it is worth writing in C at all.

### Next Time

Everything in this series so far has happened inside a single process: either a standalone C program working with Q objects of its own, or C code loaded into a Q process with `2:`. In the final part, Part 4 (link does not exist yet), we connect the two sides over a network. A running C program opens a connection to a running Q process using kdb+'s IPC (interprocess communication), sends it queries, and reads back the results as the same `QObj`s we have been working with all along. We also look at some of the other useful functions in kdb+'s C API, and the qlib wrappers for them.
