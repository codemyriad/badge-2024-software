"""Browser simulator placeholder for the badge's synchronous requests module.

The scheduler imports OTA helpers at startup, and those helpers import
``requests`` even when no network operation is performed. Pyodide does not
ship that package and the live editor deliberately has no runtime package
downloads, so keep imports working while failing clearly if firmware or user
code actually attempts a synchronous HTTP request.
"""


class Response:
    pass


def request(*args, **kwargs):
    raise OSError("synchronous badge HTTP requests are unavailable in the browser")


get = request
head = request
post = request
put = request
patch = request
delete = request
